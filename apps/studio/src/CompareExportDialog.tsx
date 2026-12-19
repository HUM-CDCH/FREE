import { useId, useRef, useState, type RefObject } from 'react'
import type { CompareExportFormat } from './compareExport'
import type { ComparisonBasis } from './extractionResultDiff'
import { ModalDialog } from './ui'

export type CompareExportScope = 'filtered' | 'all'

type CompareExportDialogProps = {
  open: boolean
  title: string
  basis: ComparisonBasis
  filteredLabel: string
  allLabel: string
  returnFocusRef?: RefObject<HTMLElement | null>
  onDismiss: () => void
  onExport: (format: CompareExportFormat, scope: CompareExportScope) => void | Promise<void>
}

const EXCEL_NOTE =
  'Comparison table plus Summary, Template Changes, and companion detail sheets (Documents for batches; Composite Details and Different Readings for documents). Cells over 32,000 characters are marked as cut.'
const CSV_NOTE = 'Flat comparison table with template relation and producing revision columns. Opens in any spreadsheet app.'

export default function CompareExportDialog({
  open,
  title,
  basis,
  filteredLabel,
  allLabel,
  returnFocusRef,
  onDismiss,
  onExport,
}: CompareExportDialogProps) {
  const titleId = useId()
  const excelNoteId = useId()
  const csvNoteId = useId()
  const initialFocusRef = useRef<HTMLButtonElement>(null)
  const [scope, setScope] = useState<CompareExportScope>('filtered')
  const [exporting, setExporting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (!open) return null

  const hasFilterChoices = filteredLabel !== allLabel
  const effectiveScope: CompareExportScope = hasFilterChoices ? scope : 'all'
  const formatClass =
    'block w-full cursor-pointer rounded px-2.5 py-1.5 text-left hover:bg-accent-soft disabled:cursor-default disabled:opacity-60'

  const triggerExport = async (format: CompareExportFormat) => {
    setExporting(true)
    setError(null)
    try {
      await onExport(format, effectiveScope)
      setExporting(false)
      onDismiss()
    } catch (cause) {
      setExporting(false)
      setError(cause instanceof Error ? cause.message : 'Could not export comparison.')
    }
  }

  return (
    <ModalDialog
      labelledBy={titleId}
      className="m-auto w-80 rounded-md border border-line bg-surface p-3 text-ink shadow-float backdrop:bg-ink/35"
      initialFocusRef={initialFocusRef}
      returnFocusRef={returnFocusRef}
      dismissDisabled={exporting}
      onDismiss={onDismiss}
    >
      <h1 id={titleId} className="mb-0.5 text-xs font-bold text-ink">
        {title}
      </h1>
      <p className="mb-2 text-[11px] text-ink-muted">
        Basis: {basis === 'model' ? 'Extracted values' : 'Values with your edits'}
      </p>

      {hasFilterChoices && (
        <label className="mb-2 block text-[11px] font-semibold text-ink-muted">
          Rows to include
          <select
            className="mt-1 block w-full rounded border border-line bg-canvas px-2 py-1 text-ink"
            value={scope}
            disabled={exporting}
            onChange={(event) => setScope(event.target.value as CompareExportScope)}
          >
            <option value="filtered">{filteredLabel}</option>
            <option value="all">{allLabel}</option>
          </select>
        </label>
      )}

      {error && (
        <p role="alert" className="mb-2 text-[11px] text-danger [overflow-wrap:anywhere]">
          {error}
        </p>
      )}

      <div className="border-t border-line pt-1">
        {(
          [
            ['xlsx', 'Excel workbook', EXCEL_NOTE, excelNoteId],
            ['csv', 'CSV file', CSV_NOTE, csvNoteId],
          ] as const
        ).map(([format, label, note, noteId], index) => (
          <button
            key={format}
            ref={index === 0 ? initialFocusRef : undefined}
            className={formatClass}
            type="button"
            disabled={exporting}
            aria-label={label}
            aria-describedby={noteId}
            onClick={() => void triggerExport(format)}
          >
            <span className="block text-[11px] font-semibold text-ink">{label}</span>
            <span id={noteId} className="block text-[11px] leading-snug text-ink-muted">
              {note}
            </span>
          </button>
        ))}
      </div>
    </ModalDialog>
  )
}
