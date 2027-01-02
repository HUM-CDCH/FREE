import { useId } from 'react'
import {
  FIELD_TYPES,
  SCALAR_FIELD_TYPES,
  type FieldType,
  type ScalarFieldType,
} from 'extraction/allowed-values'
import { Button } from './ui'

export type FieldEditing = {
  id: string
  name: string
  type: FieldType
  itemType?: ScalarFieldType | null
  allowedValues?: string[]
  recordIdentity?: true
  uniqueItems?: true
  description?: string
  newField?: boolean
  newValue?: string
}

// Field editing uses stable ids, not paths.
export default function FieldEditForm({ editing, error, focus = 'name', canBeRecordIdentity = false, onChange, onSave, onCancel }: {
  editing: FieldEditing
  error: string | null
  /** The input focused on opening: the name, or the allowed values when the row's values pill opened the form. */
  focus?: 'name' | 'values' | 'notes'
  canBeRecordIdentity?: boolean
  onChange: (e: FieldEditing) => void
  onSave: () => void
  onCancel: () => void
}) {
  const nameId = useId()
  const notesId = useId()
  const newValue = editing.newValue ?? ''
  const setNewValue = (newValue: string) => onChange({ ...editing, newValue })

  function addValue() {
    const value = newValue.trim()
    if (!value) return
    const current = editing.allowedValues ?? []
    if (current.includes(value)) { setNewValue(''); return }
    onChange({ ...editing, allowedValues: [...current, value], newValue: '' })
  }

  function removeValue(value: string) {
    const remaining = (editing.allowedValues ?? []).filter((v) => v !== value)
    onChange({ ...editing, allowedValues: remaining.length > 0 ? remaining : undefined })
  }

  if (focus === 'notes') return (
    <div className="my-0.5 flex flex-col gap-2 rounded-md border border-accent bg-accent-ghost p-2.5">
      <label htmlFor={notesId} className="text-secondary font-semibold [overflow-wrap:anywhere]">Notes for {editing.name}</label>
      <textarea id={notesId} aria-label="Field notes" autoFocus rows={3}
        className="w-full resize-y rounded border border-line bg-surface p-2 text-secondary outline-none focus-visible:border-accent"
        value={editing.description ?? ''} onChange={e => onChange({ ...editing, description: e.target.value })} />
      {error && <p role="alert" className="text-compact text-danger [overflow-wrap:anywhere]">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button onClick={onCancel}>Cancel</Button>
        <Button variant="positive" onClick={onSave}>Save</Button>
      </div>
    </div>
  )

  return (
    <div className="my-0.5 flex flex-col gap-1.5 rounded-lg border border-accent bg-accent-ghost px-2.5 py-2">
      <div className="flex items-center gap-1.5">
        <label htmlFor={nameId} className="text-overline text-ink-muted">Name</label>
        <input id={nameId}
          className="min-w-0 flex-1 rounded-md border border-line-strong bg-surface px-2 py-1 font-mono text-xs font-semibold text-ink outline-none focus-visible:border-accent"
          value={editing.name}
          placeholder="field_name"
          aria-label="Field name"
          autoFocus={focus === 'name'}
          onChange={e => onChange({ ...editing, name: e.target.value })}
          onKeyDown={e => { if (e.key === 'Enter') onSave(); if (e.key === 'Escape') onCancel() }}
        />
        <Button variant="positive" disabled={!editing.name.trim()} onClick={onSave}>Save</Button>
        <Button aria-label="Cancel field edit" onClick={onCancel}>✗</Button>
      </div>
      <div className="flex items-center gap-1.5">
        <label className="flex min-w-0 flex-1 items-center gap-2 text-overline font-semibold text-ink-muted">
          <span className="shrink-0">Type</span>
          <select
            className="min-w-0 flex-1 rounded-md border border-line-strong bg-surface px-2 py-1 font-mono text-compact text-ink outline-none focus-visible:border-accent"
            aria-label="Field type"
            value={editing.type}
            onChange={(event) => onChange({ ...editing, type: event.target.value as FieldType })}
          >
            {FIELD_TYPES.map((type) => <option key={type} value={type}>{type}</option>)}
          </select>
        </label>
        {editing.type === 'array' && (
          <label className="flex min-w-0 flex-1 items-center gap-2 text-overline font-semibold text-ink-muted">
            <span className="shrink-0">Items</span>
            <select
              className="min-w-0 flex-1 rounded-md border border-line-strong bg-surface px-2 py-1 font-mono text-compact text-ink outline-none focus-visible:border-accent"
              aria-label="Array item type"
              value={editing.itemType === null ? 'object' : editing.itemType ?? 'string'}
              onChange={(event) => onChange({
                ...editing,
                itemType: event.target.value === 'object' ? null : event.target.value as ScalarFieldType,
              })}
            >
              {SCALAR_FIELD_TYPES.map((type) => <option key={type} value={type}>{type}</option>)}
              <option value="object">object</option>
            </select>
          </label>
        )}
      </div>
      {editing.type === 'string' && (
        <div className="flex flex-col gap-1 border-t border-accent/20 pt-1.5">
          <span className="text-overline font-semibold text-ink-muted">Allowed values (leave empty for free text)</span>
          {editing.allowedValues && editing.allowedValues.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {editing.allowedValues.map((value) => (
                <span key={value} className="flex min-w-0 max-w-full items-center gap-1 rounded bg-canvas px-1.5 py-0.5 font-mono text-overline text-ink">
                  <span className="min-w-0 truncate" title={value}>{value}</span>
                  <button
                    type="button"
                    className="shrink-0 cursor-pointer text-ink-faint outline-none hover:text-danger"
                    aria-label={`Remove ${value}`}
                    onClick={() => removeValue(value)}
                  >✕</button>
                </span>
              ))}
            </div>
          )}
          <div className="flex items-center gap-1.5">
            <input
              className="min-w-0 flex-1 rounded-md border border-line-strong bg-surface px-2 py-1 font-mono text-compact text-ink outline-none focus-visible:border-accent"
              aria-label="Add allowed value"
              autoFocus={focus === 'values'}
              value={newValue}
              placeholder="add value…"
              onChange={e => setNewValue(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addValue() } }}
            />
            <Button onClick={addValue}>Add</Button>
          </div>
        </div>
      )}
      {editing.type === 'array' && (
        <label className="flex cursor-pointer items-center gap-2 text-compact text-ink">
          <input
            type="checkbox"
            className="shrink-0 accent-accent"
            checked={editing.uniqueItems === true}
            onChange={event => onChange({ ...editing, uniqueItems: event.target.checked ? true : undefined })}
          />
          <span>Keep each distinct item once in Article results. Compare all fields of each item.</span>
        </label>
      )}
      {canBeRecordIdentity && (
        <label className="flex cursor-pointer items-center gap-2 text-compact text-ink">
          <input
            type="checkbox"
            className="shrink-0 accent-accent"
            checked={editing.recordIdentity === true}
            onChange={(event) => {
              const next = { ...editing }
              if (event.target.checked) next.recordIdentity = true
              else delete next.recordIdentity
              onChange(next)
            }}
          />
          <span>Identifies each record (merges repeated entries when a document holds many records)</span>
        </label>
      )}
      <label htmlFor={notesId} className="text-secondary">Field notes
        <textarea id={notesId} aria-label="Field notes" className="block w-full rounded border border-line bg-surface p-2" value={editing.description ?? ''} onChange={e => onChange({ ...editing, description: e.target.value })} />
      </label>
      {error && <span className="text-overline font-semibold text-danger [overflow-wrap:anywhere]" role="alert">{error}</span>}
    </div>
  )
}
