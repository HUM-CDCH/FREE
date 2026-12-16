import { RECORD_SCOPE_WORDS } from '../shared/recordScopeWords'
import type { RecordScope } from 'extraction/schema'

export default function RecordScopeSelect({ value, onChange, disabled }: {
  value: RecordScope | null
  onChange: (scope: RecordScope) => void
  disabled?: boolean
}) {
  return (
    <span className="inline-flex items-center gap-0.5">
      <select
        aria-label="Record scope"
        className={`min-h-6 cursor-pointer appearance-none bg-transparent outline-none hover:text-ink disabled:cursor-default ${
          value === null ? 'font-semibold text-accent' : 'text-ink-muted'
        }`}
        value={value ?? ''}
        disabled={disabled}
        onChange={event => { if (!disabled) onChange(event.target.value as RecordScope) }}
      >
        {value === null && <option value="" disabled>One record or many?</option>}
        <option value="document">{RECORD_SCOPE_WORDS.document.long}</option>
        <option value="records">{RECORD_SCOPE_WORDS.records.long}</option>
      </select>
      <span aria-hidden="true" className="text-ink-faint">▾</span>
    </span>
  )
}
