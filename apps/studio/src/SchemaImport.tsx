import { useEffect, useRef, useState } from 'react'
import { SCALAR_FIELD_TYPES, type ScalarFieldType } from 'extraction/allowed-values'
import type { SchemaDefinition, SchemaNode } from 'extraction/schema'
import type { SchemaEditorController } from './currentSchemaRevision'
import { IMPORT_LIMITS, importDefinition, type ImportColumn } from '../shared/schemaImport'
import { authenticatedFetch } from './auth/authenticatedFetch'
import { fieldTypeWords } from './fieldTypeWords'
import { Button, ModalDialog } from './ui'

/** Every field the import creates, with its full path: a nested column is listed by its leaf, never just its group. */
function importedFields(nodes: readonly SchemaNode[], separator: string, prefix = ''): Array<{ id: string; path: string; node: SchemaNode }> {
  return nodes.flatMap((node) => {
    const path = prefix ? `${prefix}${separator}${node.name}` : node.name
    return node.children ? importedFields(node.children, separator, path) : [{ id: node.id, path, node }]
  })
}

/** What an import writes into: a document's schema editor, or the Schemas tab's new Extraction Schema. */
export type SchemaImportTarget = Pick<SchemaEditorController, 'operationScope'> & {
  confirmDefinition(definition: SchemaDefinition, workbookName: string): Promise<void>
  snapshot(): Pick<ReturnType<SchemaEditorController['snapshot']>, 'draftVersion' | 'extractionSchemaId'>
}

type Workbook = { file: File; baseVersion: number; worksheets: string[]; columns: ImportColumn[] }
type ImportState =
  | { phase: 'empty' }
  | { phase: 'previewing'; workbook: Workbook; controller: AbortController }
  | { phase: 'ready'; workbook: Workbook; error?: string }
  | { phase: 'confirming'; workbook: Workbook }

const EMPTY_IMPORT: ImportState = { phase: 'empty' }

/** The Excel codebook import, as a dialog: renders nothing while closed. `onImported` runs
 *  once a confirmed import is the schema's definition; the dialog then closes through `onClose`. A preview in flight never blocks dismissal (its
 *  response is dropped and its request aborted); only the confirmation keeps the dialog open while it saves. */
export function SchemaImport({ schema, disabled, open, onClose, onImported }: {
  schema: SchemaImportTarget
  disabled: boolean
  open: boolean
  onClose: () => void
  onImported?: () => void
}) {
  const [state, setState] = useState<ImportState>(EMPTY_IMPORT)
  const current = useRef(state)
  const [worksheet, setWorksheet] = useState(''), [header, setHeader] = useState(1), [separator, setSeparator] = useState('')
  const [description, setDescription] = useState('')
  const [groups] = useState(() => new Map<string, string>())
  const fileInput = useRef<HTMLInputElement>(null)
  const project = schema.operationScope()?.projectContextId
  useEffect(() => () => {
    const previous = current.current
    current.current = EMPTY_IMPORT
    if (previous.phase === 'previewing') previous.controller.abort()
  }, [])
  if (!project || !open) return null
  const workbook = state.phase === 'empty' ? null : state.workbook
  const file = workbook?.file
  const worksheets = workbook?.worksheets ?? []
  const columns = workbook?.columns ?? []
  const error = state.phase === 'ready' ? state.error : null
  const busy = state.phase === 'previewing'
  const confirming = state.phase === 'confirming'
  let definition: ReturnType<typeof importDefinition> | null = null, validation: string | null = null
  if (columns.length) try { definition = importDefinition(columns, description, separator, groups) }
  catch (error) { validation = error instanceof Error ? error.message : 'Invalid template.' }

  function transition(next: ImportState) {
    current.current = next
    setState(next)
  }
  function changeColumns(update: (columns: ImportColumn[]) => ImportColumn[]) {
    const previous = current.current
    if (previous.phase !== 'ready') return
    transition({ ...previous, workbook: { ...previous.workbook, columns: update(previous.workbook.columns) } })
  }
  async function preview(workbook: Workbook, sheet: string | null) {
    const previous = current.current
    if (previous.phase === 'confirming') return
    const controller = new AbortController()
    const operation: ImportState = { phase: 'previewing', workbook, controller }
    transition(operation)
    if (previous.phase === 'previewing') previous.controller.abort()
    try {
      const { file } = workbook
      if (file.size > IMPORT_LIMITS.compressed || !/\.xlsx$/i.test(file.name)) throw new Error('Choose an .xlsx workbook of at most 5 MiB.')
      const query = new URLSearchParams({ projectContextId: project!, filename: file.name, headerRow: String(header) })
      if (sheet !== null) query.set('worksheet', sheet)
      const response = await authenticatedFetch(`/api/schema_import_preview?${query}`, { method: 'POST', body: file, signal: controller.signal })
      const data = await response.json() as { worksheets: string[]; columns: ImportColumn[]; error?: { message?: string } }
      if (!response.ok) throw new Error(data.error?.message ?? 'Workbook could not be read.')
      if (current.current !== operation) return
      if (sheet !== null) groups.clear()
      transition({ phase: 'ready', workbook: { ...workbook, worksheets: data.worksheets, columns: data.columns } })
    } catch (error) {
      if (current.current === operation)
        transition({ phase: 'ready', workbook, error: error instanceof Error ? error.message : 'Workbook could not be read.' })
    }
  }
  /** Dismissal ends the preview and resets import settings. A confirmation is already saving a named definition. */
  function dismiss() {
    const previous = current.current
    if (previous.phase === 'confirming') return
    transition(EMPTY_IMPORT)
    if (previous.phase === 'previewing') previous.controller.abort()
    setWorksheet(''); setDescription(''); setSeparator(''); setHeader(1)
    onClose()
  }
  async function confirm() {
    const previous = current.current
    if (!definition || previous.phase !== 'ready') return
    const { workbook } = previous
    if (schema.snapshot().draftVersion !== workbook.baseVersion) {
      transition({ ...previous, error: 'The editor changed during preview. Close and re-upload to keep those edits.' })
      return
    }
    const operation: ImportState = { phase: 'confirming', workbook }
    transition(operation)
    try {
      await schema.confirmDefinition(definition, workbook.file.name)
    } catch (error) {
      if (current.current === operation)
        transition({ phase: 'ready', workbook, error: error instanceof Error ? error.message : 'Template could not be confirmed.' })
      return
    }
    if (current.current !== operation) return
    transition({ phase: 'ready', workbook })
    onImported?.()
    dismiss()
  }
  return (
    <ModalDialog ariaLabel="Import from Excel codebook" onDismiss={dismiss} dismissDisabled={confirming}
      className="m-auto w-[calc(100%-2rem)] max-w-2xl rounded-card border border-line bg-surface text-ink backdrop:bg-ink/55 backdrop:backdrop-blur-[2px]">
      {/* The padding sits on this wrapper: a click on the dialog element itself is a backdrop click and dismisses. */}
      <div className="p-4">
        <h2 className="text-content font-semibold">Import from Excel codebook</h2>
        <div className="mt-3 flex flex-wrap items-center gap-2 text-secondary">
          <Button onClick={() => fileInput.current?.click()} disabled={disabled || busy || confirming}>Choose workbook…</Button>
          <input ref={fileInput} className="sr-only" type="file" accept=".xlsx" aria-label="Excel codebook file" disabled={disabled || busy || confirming}
            onChange={(event) => {
              const upload = event.target.files?.[0]; if (!upload) return
              setWorksheet('')
              void preview({ file: upload, baseVersion: schema.snapshot().draftVersion, worksheets: [], columns: [] }, null)
              event.target.value = ''
            }} />
          <span className="min-w-0 text-ink-muted [overflow-wrap:anywhere]">{file ? file.name : 'An .xlsx workbook of at most 5 MiB'}</span>
        </div>
        {file && <>
          <p className="mt-2 text-compact text-ink-muted">The workbook and column data are transient. Closing or reloading an unconfirmed preview requires re-upload.</p>
          <div className="mt-2 flex flex-wrap items-end gap-3 text-secondary">
            {/* Frozen while a confirmation saves: the preview shown is the definition being committed. */}
            <label className="flex items-center gap-1">Worksheet <select aria-label="Import worksheet" className="rounded-[3px] border border-line px-1 py-0.5" value={worksheet} disabled={busy || confirming}
              onChange={(event) => { setWorksheet(event.target.value); changeColumns(() => []) }}>
              <option value="">Choose a worksheet</option>{worksheets.map((sheet) => <option key={sheet}>{sheet}</option>)}
            </select></label>
            <label className="flex items-center gap-1">Header row <input aria-label="Header row" className="w-16 rounded-[3px] border border-line px-1 py-0.5" type="number" min="1" max="5000"
              value={header} disabled={busy || confirming} onChange={(event) => { setHeader(Number(event.target.value)); changeColumns(() => []) }} /></label>
            <Button disabled={!worksheet || busy || confirming} onClick={() => workbook && void preview(workbook, worksheet)}>Preview worksheet</Button>
          </div>
          {columns.length > 0 && <fieldset disabled={busy || confirming} className="mt-3 flex flex-col gap-2 text-secondary">
            <label className="flex items-center gap-1">Record description <input aria-label="Imported record description" className="min-w-0 flex-1 rounded-[3px] border border-line px-1 py-0.5"
              value={description} onChange={(event) => setDescription(event.target.value)} /></label>
            <label className="flex items-center gap-1">Nesting separator <input aria-label="Nesting separator" className="w-32 rounded-[3px] border border-line px-1 py-0.5"
              value={separator} placeholder="Blank = flat fields" onChange={(event) => setSeparator(event.target.value)} /></label>
            <p className="text-compact text-ink-muted">Flat mode keeps separators literal. In nested mode rename literal separators into unambiguous paths. Only the header row is read; every field starts as a string and its type is a hint you can change here.</p>
            <table className="w-full table-fixed text-compact">
                <thead><tr className="text-left text-overline font-bold uppercase tracking-[0.12em] text-ink-muted">
                  <th className="py-1">Include</th><th>Name</th><th>Type</th>
                </tr></thead>
                <tbody>{columns.map((column, index) => {
                  const update = (change: Partial<ImportColumn>) => changeColumns((current) => current.map((field, at) => at === index ? { ...field, ...change } : field))
                  return <tr key={column.id} className="border-t border-line align-top">
                    <td className="py-1"><label className="inline-flex min-h-6 min-w-6 cursor-pointer items-center justify-center"><input type="checkbox" aria-label={`Include column ${column.column}`} checked={column.include} onChange={(event) => update({ include: event.target.checked })} /></label></td>
                    <td><input aria-label={`Column ${column.column} name`} className="w-full rounded-[3px] border border-line px-1 font-mono" value={column.name} onChange={(event) => update({ name: event.target.value })} /></td>
                    <td><select aria-label={`Column ${column.column} type`} className="rounded-[3px] border border-line px-1" value={column.type}
                      onChange={(event) => update({ type: event.target.value as ScalarFieldType })}>
                      {SCALAR_FIELD_TYPES.map((type) => <option key={type}>{type}</option>)}
                    </select></td>
                  </tr>
                })}</tbody>
              </table>
            {validation && <p role="alert" className="text-danger [overflow-wrap:anywhere]">{validation}</p>}
            {definition && <ul aria-label="Fields to import" className="rounded-[3px] border border-line bg-canvas p-2 font-mono text-compact [overflow-wrap:anywhere]">
              {importedFields(definition.schemaNodes, separator).map(({ id, path, node }) => <li key={id}>{path} — {fieldTypeWords(node)}</li>)}
            </ul>}
          </fieldset>}
        </>}
        {error && <p role="alert" className="mt-2 text-compact text-danger [overflow-wrap:anywhere]">{error}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <Button onClick={dismiss} disabled={confirming}>Cancel</Button>
          {file && columns.length > 0 && (
            <Button variant="positive" disabled={!definition || busy || confirming || disabled} onClick={() => void confirm()}>{schema.snapshot().extractionSchemaId ? 'Confirm as a new revision of the selected template' : 'Confirm template'}</Button>
          )}
        </div>
      </div>
    </ModalDialog>
  )
}
