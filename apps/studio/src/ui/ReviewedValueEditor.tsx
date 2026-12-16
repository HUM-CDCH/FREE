import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import type { SchemaNode } from 'extraction/schema'
import { parseReviewedValue } from '../reviewedValue'
import Button from './Button'
import { ApprovedGlyph } from './icons'
import { schemaNodesToZod } from 'extraction/schema'

// A control draws no box of its own: its field frames it with a ring, which takes no room, so a field can stand exactly
// where the text it edits stood.
const control = 'min-h-[1lh] w-full min-w-0 border-0 bg-transparent p-0 outline-none'

/** The text a value is edited from: a list of scalars as comma-separated text. */
const editableText = (value: unknown) =>
  value === null || value === undefined ? '' : Array.isArray(value) ? value.map(String).join(', ') : String(value)

/**
 * The typed editor of a reviewed value: a select for allowed values and booleans, a date or number input by type, text
 * otherwise, wrapped and as tall as the value so opening it moves nothing. Enter saves (Shift+Enter breaks the line),
 * Escape cancels; an empty value is refused ("to remove a value, Reject"), and a value the schema refuses keeps editing
 * with its reason.
 */
export default function ReviewedValueEditor({ node, initial, saveLabel, fieldClass = 'rounded-md px-2 py-1 text-content', lead,
  formId, check, onDraft, onSave, onTypedSave, onCancel }: {
  node: SchemaNode | null
  initial: unknown
  /** The label of the editor's own Save; unused with `formId`. */
  saveLabel?: ReactNode
  /** The field's frame and type. Where the field takes the place of the shown value it repeats that value's type, and
   *  undoes its own padding with negative margins. */
  fieldClass?: string
  /** Shown inside the field before the control: the glyph the shown value carried. */
  lead?: ReactNode
  /** The caller draws Save and Cancel itself, where the decision they replace was: Save submits the form of this id. */
  formId?: string
  /** Why a value that fits its field is still not saved, said at the field. */
  check?: (value: unknown) => string | null
  /** Told what is typed, as it is typed. */
  onDraft?: (text: string) => void
  onSave: (value: unknown) => void
  /** Retained corrections use the complete producing type, including composites. */
  onTypedSave?: (value: unknown) => void
  onCancel: () => void
}) {
  const id = useId()
  const composite = Boolean(onTypedSave && (node?.type === 'array' || node?.type === 'object'))
  const [draft, setDraft] = useState(() => composite ? JSON.stringify(initial, null, 2) : editableText(initial))
  const [error, setError] = useState<string | null>(null)
  const text = useRef<HTMLTextAreaElement>(null)
  // The caret starts after the value, where a correction is typed, not before it.
  useEffect(() => { text.current?.setSelectionRange(text.current.value.length, text.current.value.length) }, [])
  function save() {
    if (draft.trim() === '') { setError('Enter a value.'); return }
    const parsed = composite ? null : parseReviewedValue(node, draft)
    if (parsed?.error) { setError(parsed.error); return }
    const refusal = parsed && check?.(parsed.value)
    if (refusal) { setError(refusal); return }
    if (onTypedSave && node) {
      try {
        const value = composite ? JSON.parse(draft) : parsed!.value
        if (!schemaNodesToZod([node]).safeParse({[node.name]: value}).success) {
          setError('The value does not fit its producing field.'); return
        }
        onTypedSave(value); return
      } catch { setError('Enter valid JSON for this field.'); return }
    }
    onSave(parsed!.value)
  }
  const keys = (event: React.KeyboardEvent) => {
    if (event.key === 'Enter' && !composite && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); save() }
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onCancel() }
  }
  const edit = (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => { setDraft(event.target.value); setError(null); onDraft?.(event.target.value) }
  const common = { id, 'aria-label': 'Reviewed value', autoFocus: true, onKeyDown: keys, onChange: edit, value: draft, 'aria-invalid': error !== null || undefined,
    'aria-describedby': error ? `${id}-error` : undefined, className: control }
  // A list of scalars is edited as text, whatever its items are.
  const type = node?.type === 'array' ? undefined : node?.type
  return (
    <form id={formId} onSubmit={(event) => { event.preventDefault(); save() }} className="flex min-w-0 flex-1 flex-col gap-1.5">
      <div className="flex min-w-0 flex-col items-start gap-1.5">
        <div className={`flex min-w-0 items-start gap-1 bg-surface text-ink ring-1 ring-line-strong focus-within:ring-2 focus-within:ring-accent self-stretch ${fieldClass}`}>
          {lead}
          {composite ? (
            <textarea {...common} className={`${control} min-h-24 font-mono`} />
          ) : node?.allowedValues ? (
            <select {...common}>
              {!node.allowedValues.includes(draft) && <option value={draft}>{draft}</option>}
              {node.allowedValues.map((option) => <option key={option}>{option}</option>)}
            </select>
          ) : type === 'boolean' ? (
            <select {...common}>
              <option value="true">true</option>
              <option value="false">false</option>
            </select>
          ) : type === 'date' || type === 'number' || type === 'integer' ? (
            <input {...common} name="reviewed-value" autoComplete="off" type={type === 'date' ? 'date' : 'number'} step={type === 'number' ? 'any' : undefined} />
          ) : (
            // The hidden copy of the draft gives the textarea its height: it wraps as the shown value did and grows as it is typed.
            <span className="grid min-w-0 flex-1">
              <span aria-hidden="true" className="invisible col-start-1 row-start-1 whitespace-pre-wrap break-words">{draft} </span>
              <textarea {...common} ref={text} name="reviewed-value" autoComplete="off" rows={1} className={`${control} col-start-1 row-start-1 resize-none overflow-hidden`} />
            </span>
          )}
        </div>
        {!formId && (
          <div className="flex shrink-0 gap-1.5">
            <Button variant="outline-positive" title={composite ? undefined : 'Enter'} onClick={save}><ApprovedGlyph className="text-current" />{saveLabel}</Button>
            <Button title="Esc" onClick={onCancel}>Cancel</Button>
          </div>
        )}
      </div>
      {error && <p id={`${id}-error`} role="alert" className="m-0 text-compact font-normal text-danger">{error}</p>}
    </form>
  )
}
