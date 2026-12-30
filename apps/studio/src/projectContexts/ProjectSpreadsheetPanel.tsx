import { useEffect, useId, useRef, useState, type RefObject } from 'react'
import type { ProjectSpreadsheetVersion } from '../../shared/projectSpreadsheet.contract'
import { compressedWorkbookLimitMessage, PROJECT_SHEET_LIMITS } from '../../shared/schemaImport'
import type { ProjectSpreadsheetApi } from '../projectApi'
import { Button, ModalDialog } from '../ui'

const FORMAT_EXAMPLE_COLUMNS = [
  'filename',
  'patient.name',
  'patient.address.city',
  'diagnosis.code',
]
const FORMAT_EXAMPLE_ROW = [
  'report-01.pdf',
  'Alex Rivera',
  'Boston',
  'J45.909',
]

/** Shows how a dot-separated header row nests into a hierarchical schema —
 *  triggered from the spreadsheet-import help link, since the mapping from
 *  flat columns to nested fields isn't obvious from prose alone. */
function SpreadsheetFormatExampleDialog({
  onDismiss,
  returnFocusRef,
}: {
  onDismiss: () => void
  returnFocusRef: RefObject<HTMLElement | null>
}) {
  const titleId = useId()
  const closeRef = useRef<HTMLButtonElement>(null)

  return (
    <ModalDialog
      className="m-auto w-full max-w-lg rounded-card border border-line bg-surface p-5 text-ink backdrop:bg-ink/55 backdrop:backdrop-blur-[2px]"
      labelledBy={titleId}
      initialFocusRef={closeRef}
      returnFocusRef={returnFocusRef}
      onDismiss={onDismiss}
    >
      <h2 id={titleId} className="text-sm font-bold text-ink">
        Nesting fields with a hierarchy separator
      </h2>
      <p className="mt-2 text-[11px] leading-relaxed text-ink-muted">
        Set a separator (e.g. "."), then use it in column headers. Columns
        that share a prefix group into one nested field.
      </p>

      <div className="mt-3 overflow-x-auto rounded-md border border-line">
        <table className="w-full border-collapse text-[10.5px]">
          <thead>
            <tr>
              {FORMAT_EXAMPLE_COLUMNS.map((header) => (
                <th
                  key={header}
                  className="border-b border-line bg-accent-soft px-2 py-1 text-left font-mono font-semibold text-accent"
                >
                  {header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr>
              {FORMAT_EXAMPLE_ROW.map((value, index) => (
                <td
                  key={FORMAT_EXAMPLE_COLUMNS[index]}
                  className="px-2 py-1 text-ink"
                >
                  {value}
                </td>
              ))}
            </tr>
          </tbody>
        </table>
      </div>

      <p className="mt-3 text-[11px] font-semibold text-ink">Becomes:</p>
      <div className="mt-1 rounded-md border border-line bg-ink/[0.03] p-3 text-[11px] leading-relaxed text-ink">
        <ul className="space-y-1">
          <li>
            <span className="font-semibold">patient</span>
            <ul className="mt-1 space-y-1 border-l border-line pl-3">
              <li>
                name: <span className="text-ink-muted">Alex Rivera</span>
              </li>
              <li>
                <span className="font-semibold">address</span>
                <ul className="mt-1 space-y-1 border-l border-line pl-3">
                  <li>
                    city: <span className="text-ink-muted">Boston</span>
                  </li>
                </ul>
              </li>
            </ul>
          </li>
          <li>
            <span className="font-semibold">diagnosis</span>
            <ul className="mt-1 space-y-1 border-l border-line pl-3">
              <li>
                code: <span className="text-ink-muted">J45.909</span>
              </li>
            </ul>
          </li>
        </ul>
      </div>

      <div className="mt-4 flex justify-end">
        <Button ref={closeRef} size="md" onClick={onDismiss}>
          Got it
        </Button>
      </div>
    </ModalDialog>
  )
}

export default function ProjectSpreadsheetPanel({
  projectContextId, api, onSaved, disabled = false,
}: {
  projectContextId: string
  api: ProjectSpreadsheetApi
  onSaved: () => void
  disabled?: boolean
}) {
  const [spreadsheetExpanded, setSpreadsheetExpanded] = useState<boolean | null>(null)
  const [spreadsheet, setSpreadsheet] = useState<
    | { status: 'loading' }
    | { status: 'ready'; version: ProjectSpreadsheetVersion | null }
    | { status: 'error'; message: string }
  >({ status: 'loading' })
  const [spreadsheetUploading, setSpreadsheetUploading] = useState(false)
  const [spreadsheetError, setSpreadsheetError] = useState<string | null>(null)
  const [spreadsheetDragging, setSpreadsheetDragging] = useState(false)
  const [showFormatExample, setShowFormatExample] = useState(false)
  const formatExampleTrigger = useRef<HTMLButtonElement>(null)
  const [separator, setSeparator] = useState('')
  const [pendingFile, setPendingFile] = useState<File | null>(null)
  const [spreadsheetTemplate, setSpreadsheetTemplate] = useState<
    { status: 'idle' | 'building' | 'saved' } | { status: 'failed'; message: string }
  >({ status: 'idle' })
  const busy = disabled || spreadsheetUploading || spreadsheetTemplate.status === 'building'
  // A file can be chosen once the read of the current spreadsheet has settled, even when it failed.
  const choosable = !busy && spreadsheet.status !== 'loading'
  const spreadsheetShown = spreadsheetExpanded ??
    ((spreadsheet.status === 'ready' && spreadsheet.version !== null) ||
      spreadsheetUploading || spreadsheetTemplate.status !== 'idle')
  const lifetime = useRef<AbortController | null>(null)
  // Bumped by Try again after a failed read of the current spreadsheet.
  const [readAttempt, setReadAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    return () => controller.abort()
  }, [projectContextId, api])

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    api.current(projectContextId, signal).then(
      version => {
        if (!signal.aborted) setSpreadsheet({ status: 'ready', version })
      },
      error => {
        if (!signal.aborted) setSpreadsheet({
          status: 'error',
          message: error instanceof Error ? error.message : 'Unknown error.',
        })
      },
    )
    return () => controller.abort()
  }, [projectContextId, api, readAttempt])

  // Never while a file uploads, so a read and an upload never race to set the current spreadsheet.
  function retryRead() {
    if (busy || spreadsheet.status !== 'error') return
    setSpreadsheet({ status: 'loading' })
    setReadAttempt(attempt => attempt + 1)
  }

  function chooseFile(file: File) {
    if (!choosable) return
    setSpreadsheetError(null)
    setSpreadsheetTemplate({ status: 'idle' })
    if (file.size > PROJECT_SHEET_LIMITS.compressed) {
      setPendingFile(null)
      setSpreadsheetError(compressedWorkbookLimitMessage(file.size))
      return
    }
    if (api.local) setPendingFile(file)
    else void uploadSpreadsheetFile(file)
  }

  async function uploadSpreadsheetFile(file: File) {
    if (!choosable) return
    const signal = lifetime.current!.signal
    // After a failed read the current revision is unknown and goes as none: Web ignores it, and Desktop refuses the
    // upload (`spreadsheet_changed`) when a revision exists, rather than add one over a revision it was not shown.
    const shownVersionId = spreadsheet.status === 'ready' ? spreadsheet.version?.projectSpreadsheetVersionId ?? null : null
    setSpreadsheetUploading(true)
    setSpreadsheetError(null)
    try {
      const version = await api.upload(projectContextId, file, shownVersionId, signal)
      if (signal.aborted) return
      setSpreadsheet({ status: 'ready', version })
      setPendingFile(null)
    } catch (error) {
      if (!signal.aborted) setSpreadsheetError(
        error instanceof Error ? error.message : 'The spreadsheet could not be uploaded.',
      )
    } finally {
      if (!signal.aborted) setSpreadsheetUploading(false)
    }
  }

  async function createSchemaFromSpreadsheet() {
    if (busy || pendingFile || spreadsheet.status !== 'ready' || !spreadsheet.version) return
    const signal = lifetime.current!.signal
    setSpreadsheetTemplate({ status: 'building' })
    try {
      await api.suggest(projectContextId, spreadsheet.version.projectSpreadsheetVersionId, separator.trim() || undefined, signal)
      if (signal.aborted) return
      setSpreadsheetTemplate({ status: 'saved' })
      onSaved()
    } catch (error) {
      if (!signal.aborted) setSpreadsheetTemplate({
        status: 'failed',
        message: error instanceof Error ? error.message : 'The template could not be built from the spreadsheet.',
      })
    }
  }

  return (
    <section
      className="mb-6 space-y-3 border-b border-line pb-6"
      aria-label="From a spreadsheet"
    >
    <h2 className="text-xs font-bold text-ink-muted">
      <button
        type="button"
        aria-expanded={spreadsheetShown}
        aria-controls="project-spreadsheet-schema"
        onClick={() => setSpreadsheetExpanded(!spreadsheetShown)}
        className="inline-flex cursor-pointer items-center gap-1.5 rounded-sm outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/40"
      >
        <span
          aria-hidden="true"
          className={`inline-block text-[10px] transition-transform ${spreadsheetShown ? 'rotate-90' : ''}`}
        >
          ▶
        </span>
        Or suggest a template from a spreadsheet of examples
      </button>
    </h2>
    {spreadsheetShown && (
      <div id="project-spreadsheet-schema" className="space-y-3">
        <button
          ref={formatExampleTrigger}
          type="button"
          onClick={() => setShowFormatExample(true)}
          className="text-[11px] font-semibold text-accent underline decoration-dotted underline-offset-2 outline-none focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-accent/40"
        >
          How should I format my spreadsheet?
        </button>
        {showFormatExample && (
          <SpreadsheetFormatExampleDialog
            onDismiss={() => setShowFormatExample(false)}
            returnFocusRef={formatExampleTrigger}
          />
        )}

        {spreadsheet.status === 'error' && (
          <p className="text-[11px] text-danger [overflow-wrap:anywhere]" role="alert">
            Could not load this project's spreadsheet. {spreadsheet.message}{' '}
            <Button variant="secondary" size="sm" disabled={busy} onClick={retryRead}>Try again</Button>
          </p>
        )}
        {spreadsheet.status === 'ready' && spreadsheet.version && (
          <p className="text-[11px] text-ink-faint [overflow-wrap:anywhere]">
            Current spreadsheet:{' '}
            <span className="font-semibold text-ink">
              {spreadsheet.version.originalFilename}
            </span>{' '}
            (revision {spreadsheet.version.revisionNumber}, {api.local ? 'saved' : 'uploaded'}{' '}
            {new Date(spreadsheet.version.createdAt).toLocaleDateString(
              undefined,
              { dateStyle: 'medium' },
            )}
            )
          </p>
        )}

        <div className="flex flex-col gap-3">
          <label
            className={`flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed px-4 py-4 text-center text-xs font-semibold outline-none transition-colors focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/40 ${
              spreadsheetDragging
                ? 'border-accent bg-accent-soft text-accent'
                : 'border-line-strong text-ink hover:border-accent'
            }`}
            onDragEnter={(event) => {
              event.preventDefault()
              setSpreadsheetDragging(true)
            }}
            onDragOver={(event) => event.preventDefault()}
            onDragLeave={(event) => {
              const next = event.relatedTarget
              if (
                !(next instanceof Node) ||
                !event.currentTarget.contains(next)
              )
                setSpreadsheetDragging(false)
            }}
            onDrop={(event) => {
              event.preventDefault()
              setSpreadsheetDragging(false)
              const file = event.dataTransfer.files[0]
              if (file) chooseFile(file)
            }}
          >
            {spreadsheetUploading
              ? api.local ? 'Saving…' : 'Uploading…'
              : spreadsheet.status === 'ready' && spreadsheet.version
                ? 'Drop a new revision here, or click to browse'
                : 'Drop a spreadsheet here, or click to browse'}
            <input
              className="sr-only"
              type="file"
              accept=".xlsx"
              disabled={!choosable}
              onChange={(event) => {
                const file = event.target.files?.[0]
                event.target.value = ''
                if (file) chooseFile(file)
              }}
            />
          </label>

          {api.local && (
            <p className="text-[11px] leading-relaxed text-ink-muted">
              Choose an .xlsx workbook up to 5 MiB. The project keeps the headers and nonblank rows of the first sheet,
              including answer rows, locally and in backups. Only the first row supplies template fields.
              The filename column is excluded. No model is called.
            </p>
          )}
          {pendingFile && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="break-all">{pendingFile.name}</span>
              <Button size="sm" disabled={!choosable} onClick={() => void uploadSpreadsheetFile(pendingFile)}>
                Save spreadsheet
              </Button>
              <Button size="sm" disabled={busy} onClick={() => { setPendingFile(null); setSpreadsheetError(null) }}>
                Cancel
              </Button>
            </div>
          )}

          <details className="text-[11px] text-ink-muted">
            <summary className="cursor-pointer select-none font-semibold">
              Options
            </summary>
            <div className="mt-2 flex flex-wrap items-center gap-3">
              <label className="inline-flex items-center gap-1.5">
                Hierarchy separator
                <input
                  className="h-7 w-14 rounded-md border border-line bg-surface px-2 text-xs text-ink outline-none focus-visible:border-accent"
                  type="text"
                  maxLength={4}
                  disabled={busy}
                  placeholder="none"
                  aria-label="Hierarchy separator (optional)"
                  value={separator}
                  onChange={(event) => setSeparator(event.target.value)}
                />
              </label>

            </div>
          </details>

          <Button
            size="sm"
            className="self-start"
            disabled={
              spreadsheet.status !== 'ready' ||
              !spreadsheet.version ||
              busy || pendingFile !== null
            }
            onClick={() => void createSchemaFromSpreadsheet()}
          >
            Generate template suggestion
          </Button>
        </div>

        {spreadsheetError && (
          <p className="text-[11px] text-danger [overflow-wrap:anywhere]" role="alert">
            {spreadsheetError}
          </p>
        )}
        {spreadsheetTemplate.status === 'building' && (
          <p className="text-xs text-ink-muted" aria-busy="true">
            Building…
          </p>
        )}
        {spreadsheetTemplate.status === 'failed' && (
          <p className="text-[11px] text-danger [overflow-wrap:anywhere]" role="alert">
            {spreadsheetTemplate.message}
          </p>
        )}
        {spreadsheetTemplate.status === 'saved' && (
          <p className="text-[11px] text-ink-muted" role="status">
            Saved as a new Extraction Template named after the spreadsheet, listed above. Open it to review or
            edit its fields.
          </p>
        )}
      </div>
    )}
    </section>
  )
}
