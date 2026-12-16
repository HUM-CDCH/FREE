import { useReducer, useState } from 'react'
import type { SavedSchemaDefinition, SchemaDefinition, SchemaNode } from 'extraction/schema'
import type { SchemaInputHandle, SchemaLocalInput } from '../../studio/src/currentSchemaRevision'
import { newSchemaTreeViolation } from '../../studio/src/schemaEditorTree'
import { useSchemaFields } from '../../studio/src/useSchemaFields'
import RecordScopeSelect from '../../studio/src/RecordScopeSelect'
import { Button } from '../../studio/src/ui'
import { parseDraft } from '../src/definition.ts'
import { call } from './native.ts'
import { useSession } from './session.ts'

// A local field save changes only this draft. Drag, Undo and the edit form read its latest snapshot.
function fieldDraft(initial: SavedSchemaDefinition | undefined, publish: () => void) {
  let draft: SchemaDefinition = {
    recordDescription: initial?.recordDescription ?? '',
    schemaNodes: initial?.schemaNodes ?? [],
  }
  let input: SchemaLocalInput | null = null
  let handle: SchemaInputHandle | null = null
  function snapshot() {
    return { draft, input, editingBlockedReason: input && 'Save or Cancel the open edit first.', replacementVersion: 0 }
  }
  function commit(change: (nodes: SchemaNode[]) => SchemaNode[]) {
    if (input) return { ok: false, reason: 'validation', message: snapshot().editingBlockedReason! } as const
    const schemaNodes = change(draft.schemaNodes)
    const violation = newSchemaTreeViolation(draft.schemaNodes, schemaNodes)
    if (violation) return { ok: false, ...violation } as const
    draft = { ...draft, schemaNodes }
    publish()
    return { ok: true } as const
  }
  return {
    snapshot,
    describe(recordDescription: string) {
      draft = { ...draft, recordDescription }
      publish()
    },
    commit,
    inputHandle: () => input && handle,
    beginInput(kind: SchemaLocalInput['kind'], value: string, apply: (text: string) => SchemaDefinition) {
      if (input) throw Error(snapshot().editingBlockedReason!)
      const id = Symbol()
      input = { id, kind, value, stale: false, error: null }
      handle = {
        update(value) {
          if (input?.id !== id) return
          input = { ...input, value, error: null }
          publish()
        },
        cancel() {
          if (input?.id !== id) return
          input = null
          publish()
        },
        save() {
          if (input?.id !== id) return false
          const edit = input
          try {
            const next = apply(edit.value)
            input = null
            const result = commit(() => next.schemaNodes)
            if (result.ok) return true
            throw Error(result.message)
          } catch (error) {
            input = { ...edit, error: error instanceof Error ? error.message : 'Invalid field.' }
            publish()
            return false
          }
        },
      }
      publish()
      return handle
    },
  }
}

type Props = { projectId: string; initial?: SavedSchemaDefinition; select: (id: string) => void }
export default function Editor({ projectId, initial, select }: Props) {
  const { work, busy } = useSession()
  const [, publish] = useReducer(revision => revision + 1, 0)
  const [schema] = useState(() => fieldDraft(initial, publish))
  const { draft, input, editingBlockedReason } = schema.snapshot()
  const [scope, setScope] = useState(initial ? initial.recordScope : 'document' as const)
  const [error, setError] = useState('')
  const { list, moveDialog, staleInput, scrollRef, toast, dragOverlay, editDisabled } = useSchemaFields({ schema, nodes: draft.schemaNodes })

  function save() {
    if (busy || input) return
    let definition: SavedSchemaDefinition
    try {
      definition = parseDraft({ ...draft, recordScope: scope })
    } catch (reason) {
      setError(reason instanceof Error && reason.message === 'duplicate'
        ? 'Give each field a unique name within its group.'
        : 'Choose one record or many, describe the record and add fields. Each group needs at least one field.')
      return
    }
    setError('')
    void work('Saving template…', async () => {
      const { id } = await call<{ id: string }>('saveSchema', { projectId, definition })
      select(id)
    })
  }

  return (
    <fieldset onChange={() => { if (error) setError('') }} disabled={!!busy} className="template-pane relative flex h-full min-h-0 min-w-0 flex-col text-ink">
      {moveDialog}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5 text-secondary">
        <RecordScopeSelect value={scope} onChange={setScope} disabled={!!input} />
      </header>
      <div className="relative flex min-h-0 flex-auto flex-col">
        <div ref={scrollRef} className="scrollbar-subtle min-h-0 flex-auto overflow-y-auto px-4 py-3">
          <label className="mb-3 block text-compact font-semibold text-ink-muted">Description
            <textarea name="description" aria-label="Description" rows={2} placeholder="Describe the record this template extracts…"
              className="mt-1 block w-full resize-y rounded-[3px] border border-line bg-surface px-2 py-1 text-secondary font-normal leading-relaxed text-ink outline-none focus:border-accent"
              disabled={!!input} maxLength={1000} value={draft.recordDescription}
              onChange={event => schema.describe(event.target.value)} />
          </label>
          {staleInput}
          {list}
          <p className="mt-2 text-compact text-ink-muted">To nest a field, use Move and select its group.</p>
        </div>
        {toast}
      </div>
      {error && <p role="alert" className="px-4 pb-2 text-compact text-danger">{error}</p>}
      <footer className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-line px-4 py-2">
        <span className="min-w-24 flex-1 text-compact text-ink-muted">{editingBlockedReason ?? 'Save as a new draft for review.'}</span>
        <Button variant="positive" disabled={editDisabled || !!busy || !scope || !draft.recordDescription.trim() || !draft.schemaNodes.length} onClick={save}>Save template</Button>
      </footer>
      {dragOverlay}
    </fieldset>
  )
}
