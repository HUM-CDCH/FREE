import RecordScopeSelect from './RecordScopeSelect'
import { useSchemaFields } from './useSchemaFields'
import { withEditedDescription } from './schemaEditorTree'
import { SchemaDefinitionBody } from './SchemaView'
import { SchemaImport, type PreviewWorkbook } from './SchemaImport'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { sourceCoverageNotice } from './sourceCoverageNotice'
import type { SchemaEditorController } from './currentSchemaRevision'
import {
  type RecordScope,
  type SchemaNode,
  enumerateFieldPaths,
  mkId,
  parseSchemaDefinition,
  schemaDefinitionToTemplate,
  type SchemaDefinition,
} from 'extraction/schema'
import type { SchemaRevisionSummary } from '../shared/schemaRevision.contract'
import { Button, EmptyState, ModalDialog, SegmentedControl } from './ui'
import ActionsMenu, { type ActionItem } from './ActionsMenu'
import SchemaNameEditor from './SchemaNameEditor'
import { SchemaSaveStatus } from './SchemaSaveStatus'
import { defaultSchemaName } from './schemaNames'
import SchemaRevisionDiffView from './SchemaRevisionDiffView'
import type { SchemaProposalReview } from './useSchemaProposalReview'

const EMPTY_NODES: SchemaNode[] = []

/** Current templates read compactly; older definitions that cannot use that format remain inspectable. */
function templateCode(definition: SchemaDefinition): string {
  try { return JSON.stringify(schemaDefinitionToTemplate(definition), null, 2) }
  catch { return JSON.stringify(definition, null, 2) }
}

export const CONVERSATION_EMPTY = "Edit through drag and drop, or describe a change. I'll show you the changes before you apply them."

export type SchemaPanelProps = {
  schema: SchemaEditorController
  /** Extraction Schema generation; omitted where generation is unavailable. */
  onGenerateInstructions?: (instruction: string) => void
  /** Clear-schema behaviour: workspace reset, batch empty-and-flush, etc. */
  onClearDraft: () => void | Promise<void>
  sourceDocumentName: string
  /** The open Source Representation: a source declaration shows only beside the source it describes. */
  sourceRepresentationId?: string
  schemaName?: string | null
  onRenameSchema?: (name: string) => Promise<string | null>
  /** The Article/Catalog choice under the schema name; null until one is saved. */
  recordScope?: { value: RecordScope | null; onChange: (scope: RecordScope) => void; disabled?: boolean }
  /** Host-owned review and conversation; the editor never starts a conversation. */
  proposalReview: SchemaProposalReview
  revealed: { seq: number; ids: Iterable<string> }
  onRegenerate?: () => void
  onCompareRevisions?: (fromRevisionId: string, toRevisionId: string) => void
  previewWorkbook?: PreviewWorkbook
}

function WorkingIndicator({ onStop, committing = false }: { onStop: () => void; committing?: boolean }) {
  return (
    <div className="flex flex-col items-center gap-3 rounded-md border border-line bg-canvas px-4 py-8 text-center" aria-live="polite">
      <span aria-hidden="true" className="animate-spin-slow size-7 rounded-full border-[3px] border-line border-t-accent" />
      <p className="text-content font-semibold text-ink">{committing ? 'Saving template…' : 'Producing template…'}</p>
      <p className="max-w-[34ch] text-secondary leading-snug text-ink-muted">This can take a while on large documents.</p>
      <Button variant="danger" size="sm" className="mt-1" disabled={committing} onClick={onStop}>Stop</Button>
    </div>
  )
}

const dialogCls =
  'm-auto w-full max-w-sm overscroll-contain rounded-card border border-line bg-surface p-4 text-ink backdrop:overflow-hidden backdrop:overscroll-contain backdrop:bg-ink/55 backdrop:backdrop-blur-[2px]'

/** The record description's height in rows (§5): two at rest, growing with its wrapped text to six. */
const DESCRIPTION_ROWS = { min: 2, max: 6 }
/** `leading-relaxed` at `text-secondary` (12px × 1.625), for a computed style that has none (jsdom). */
const DESCRIPTION_LINE_HEIGHT = 19.5

/** The record description's rows for its wrapped text (not only its line breaks), from two to six: measured at the
 *  minimum so it can shrink too. The rows are written to the element directly; React renders the constant minimum. */
function fitDescriptionRows(element: HTMLTextAreaElement) {
  element.rows = DESCRIPTION_ROWS.min
  const style = getComputedStyle(element)
  const lineHeight = parseFloat(style.lineHeight) || DESCRIPTION_LINE_HEIGHT
  const padding = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0)
  const lines = Math.round((element.scrollHeight - padding) / lineHeight)
  element.rows = Math.min(DESCRIPTION_ROWS.max, Math.max(DESCRIPTION_ROWS.min, lines))
}

function SchemaPanel({
  schema,
  onGenerateInstructions,
  onClearDraft,
  sourceDocumentName,
  sourceRepresentationId,
  schemaName,
  onRenameSchema,
  recordScope,
  proposalReview,
  revealed,
  onRegenerate,
  onCompareRevisions,
  previewWorkbook,
}: SchemaPanelProps) {
  const snap = useSyncExternalStore(schema.subscribe, schema.snapshot)
  const inputHandle = schema.inputHandle()
  const descriptionInputId = useId()
  const codeInputId = useId()
  const nodes =
    snap.historicalPreview?.schemaNodes ?? snap.draft?.schemaNodes ?? EMPTY_NODES
  const editorReadOnly = snap.historicalPreview !== null
  const [view, setView] = useState<'fields' | 'code'>('fields')
  const fields = useSchemaFields({ schema, nodes, editorReadOnly, proposalReview, revealed, view })
  const { scrollRef, editDisabled, editingError, mutationError, setMutationError, saveEdit, cancelEdit, begin, reset } = fields
  const jsonEditMode = snap.input?.kind === 'json'
  const jsonDraft = jsonEditMode ? snap.input!.value : ''
  const jsonEditError = editingError
  const [historyError, setHistoryError] = useState<string | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [comparingRevisions, setComparingRevisions] = useState<{ from: string; to: string } | null>(null)
  const [creatingFromHistory, setCreatingFromHistory] = useState(false)
  const [confirmingDeleteSchema, setConfirmingDeleteSchema] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [reloadingConflict, setReloadingConflict] = useState(false)
  const reloadingConflictRef = useRef(false)
  const [reloadConflictError, setReloadConflictError] = useState<string | null>(null)
  const recordDescriptionDraft = snap.input?.kind === 'description' ? snap.input.value : snap.historicalPreview?.recordDescription ?? snap.draft?.recordDescription ?? ''
  const creatingFromHistoryRef = useRef(false)

  const ready = snap.view === 'editing'
  // A recovered running request continues a send made before the reload, and a send opens the conversation.
  const shownScope = snap.historicalPreview ? snap.historicalPreview.recordScope ?? null : recordScope?.value ?? null

  const resetEditorUi = useCallback(
    (cleared = false) => {
      reset()
      setView('fields')
      setHistoryError(null)
      setReloadConflictError(null)
      setConfirmingDeleteSchema(false)
      if (cleared) {
        setHistoryOpen(false)
      }
    },
    [reset],
  )
  const observedReplacementVersion = useRef(snap.replacementVersion)
  useEffect(() => {
    if (observedReplacementVersion.current === snap.replacementVersion) return
    observedReplacementVersion.current = snap.replacementVersion
    resetEditorUi()
  }, [resetEditorUi, snap.replacementVersion])

  function openRevisionDiff(fromRevisionId: string, toRevisionId: string) {
    setHistoryOpen(false)
    if (onCompareRevisions) {
      onCompareRevisions(fromRevisionId, toRevisionId)
      return
    }
    setComparingRevisions({ from: fromRevisionId, to: toRevisionId })
  }

  async function previewHistory(revision: SchemaRevisionSummary) {
    setHistoryOpen(false)
    if (revision.revisionNumber === snap.currentRevisionNumber) {
      schema.closeHistoricalPreview()
      return
    }
    setHistoryError(null)
    try {
      await schema.previewHistoricalRevision(revision.schemaRevisionId)
    } catch (error) {
      setHistoryError(
        error instanceof Error
          ? error.message
          : 'Could not load the historical Template Revision.',
      )
    }
  }

  async function createFromHistory() {
    const revision = schema.snapshot().historicalPreview
    if (!revision || creatingFromHistoryRef.current) return

    creatingFromHistoryRef.current = true
    setCreatingFromHistory(true)
    setHistoryError(null)
    try {
      await schema.createCurrentRevisionFromHistory(revision.schemaRevisionId)
    } catch (error) {
      setHistoryError(
        error instanceof Error
          ? error.message
          : 'Could not create a Current Template Revision from history.',
      )
    } finally {
      creatingFromHistoryRef.current = false
      setCreatingFromHistory(false)
    }
  }

  async function reloadConflict() {
    if (reloadingConflictRef.current) return
    reloadingConflictRef.current = true
    setReloadingConflict(true)
    setReloadConflictError(null)
    try {
      await schema.reloadFromServer()
    } catch (error) {
      setReloadConflictError(
        error instanceof Error
          ? error.message
          : 'Could not reload the Current Template Revision.',
      )
    } finally {
      reloadingConflictRef.current = false
      setReloadingConflict(false)
    }
  }

  async function deleteSchema() {
    try {
      await onClearDraft()
    } catch {
      return
    }
    resetEditorUi(true)
  }

  function startCodeEdit() {
    const base = schema.snapshot().draft
    if (!base) return
    const baseFields = enumerateFieldPaths(base.schemaNodes)
    const pathCounts = new Map<string, number>()
    const baseIdByPath = new Map<string, string>()
    for (const entry of baseFields) {
      const key = JSON.stringify(entry.path)
      pathCounts.set(key, (pathCounts.get(key) ?? 0) + 1)
      baseIdByPath.set(key, entry.id)
    }
    for (const [key, count] of pathCounts) {
      if (count !== 1) baseIdByPath.delete(key)
    }
    begin('json', JSON.stringify(base, null, 2), value => {
      const parsed = JSON.parse(value)
      const explicitIds = new Set<string>()
      const collectIds = (nodes: Array<Record<string, unknown>>) => {
        for (const node of nodes) {
          if (typeof node.id === 'string' && node.id) explicitIds.add(node.id)
          if (Array.isArray(node.children)) collectIds(node.children)
        }
      }
      if (Array.isArray(parsed.schemaNodes)) collectIds(parsed.schemaNodes)
      const usedIds = new Set<string>()
      const withIds = (nodes: Array<Record<string, unknown>>, parentPath: readonly string[] = []): Array<Record<string, unknown>> => nodes.map(node => {
        const name = typeof node.name === 'string' ? node.name : ''
        const path = [...parentPath, name]
        const pathKey = JSON.stringify(path)
        let id = typeof node.id === 'string' && node.id ? node.id : undefined
        if (!id) {
          const matched = name ? baseIdByPath.get(pathKey) : undefined
          id = matched && !explicitIds.has(matched) && !usedIds.has(matched) ? matched : mkId()
        }
        usedIds.add(id)
        return {
          ...node,
          id,
          ...(Array.isArray(node.children) ? { children: withIds(node.children, path) } : {}),
        }
      })
      const definition = parseSchemaDefinition({ ...parsed, schemaNodes: withIds(parsed.schemaNodes) })
      const previous = new Map(baseFields.map(({ id, node }) => [id, node]))
      const reconcile = (nodes: SchemaNode[]): SchemaNode[] => nodes.map(node => {
        const original = previous.get(node.id)
        const next = original?.descriptionSource ? withEditedDescription(node, node.description, original) : node
        return next.children ? { ...next, children: reconcile(next.children) } : next
      })
      return { ...definition, schemaNodes: reconcile(definition.schemaNodes) }
    })
  }
  const importDisabled = editorReadOnly || snap.useBlockedReason !== null || !schema.operationScope()?.projectContextId
  const menuItems: ActionItem[] = [
    { id: 'import', label: 'Import from Excel codebook…', onSelect: () => { if (!schema.snapshot().useBlockedReason) setImportOpen(true) }, disabled: importDisabled },
    // "Edit as code" opens the code view ready to edit (§5); Fields | Code switches to it for reading. A session already
    // open keeps its unsaved code and its error: choosing the action again only shows it.
    { id: 'code', label: 'Edit as code', onSelect: () => { if (!jsonEditMode) startCodeEdit() }, disabled: snap.editingBlockedReason !== null && !jsonEditMode },
    {
      id: 'history', label: 'History', onSelect: () => setHistoryOpen(true),
      disabled: snap.history.length === 0 || creatingFromHistory || snap.creatingFromRevisionId !== null || snap.previewingRevisionId !== null,
    },
    ...(onRegenerate
      ? [{ id: 'regenerate', label: 'Regenerate from the document…', onSelect: () => onRegenerate?.(), disabled: snap.useBlockedReason !== null }]
      : []),
    { id: 'clear', label: 'Clear template', tone: 'danger' as const, divider: true, onSelect: () => setConfirmingDeleteSchema(true), disabled: snap.editingBlockedReason !== null },
  ]

  /** Measures the explicitly opened record-description form. */
  const descriptionRef = useRef<HTMLTextAreaElement>(null)
  // Grows by content, not by line breaks: measured on every edit and whenever the textarea mounts.
  useLayoutEffect(() => {
    if (descriptionRef.current) fitDescriptionRows(descriptionRef.current)
  }, [recordDescriptionDraft, ready, view, editorReadOnly, snap.input?.kind])
  // And whenever its width changes with no edit: a rail resize re-wraps the text, and so does the Schema tab shown again
  // after it was hidden (0px wide while hidden, so it is measured once it is shown). Height-only notifications are the
  // rows just set; measuring on them would loop. The measurement waits for the next frame: resizing the observed
  // element inside its own notification is the "ResizeObserver loop" error.
  useEffect(() => {
    const element = descriptionRef.current
    if (!element || typeof ResizeObserver === 'undefined') return
    let width: number | null = null
    let frame = 0
    const observer = new ResizeObserver((entries) => {
      const next = entries[entries.length - 1]!.contentRect.width
      if (next === width) return
      width = next
      if (next === 0) return
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => fitDescriptionRows(element))
    })
    observer.observe(element)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [ready, view, editorReadOnly, snap.input?.kind])
  /** Names a schema that has none yet (an import); a rejected rename shows like any other failed edit. */
  async function renameNewSchema(name: string) {
    const rejected = await onRenameSchema?.(name)
    if (rejected) setMutationError(rejected)
  }

  function editDescription() {
    const base = schema.snapshot().draft
    if (base) begin('description', base.recordDescription, value => ({ ...base, recordDescription: value }))
  }
  const instructing = (snap.view === 'empty' || snap.view === 'failed') && !!onGenerateInstructions

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      {snap.useBlockedReason && <p role="status" className="px-4 text-compact">{snap.useBlockedReason}</p>}
      {fields.moveDialog}
      {/* ── Header ── */}
      <header className="flex shrink-0 flex-col gap-1 border-b border-line px-4 pb-2 pt-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0 flex-1 text-content font-semibold text-ink">
            {schemaName && ready ? (
              editorReadOnly || !onRenameSchema ? (
                <h2 className="h-7 truncate leading-7" title={schemaName}>{schemaName}</h2>
              ) : (
                <SchemaNameEditor name={schemaName} nameAs="h2" onSubmit={onRenameSchema} />
              )
            ) : (
              <h2 className="h-7 truncate leading-7" title={sourceDocumentName}>{sourceDocumentName}</h2>
            )}
          </div>
          {ready && (
            <div className="flex shrink-0 items-center gap-2">
              <SegmentedControl
                aria-label="Template view"
                value={view}
                onChange={setView}
                options={[{ value: 'fields', label: 'Fields' }, { value: 'code', label: 'Code' }]}
              />
              {!editorReadOnly && <ActionsMenu label="Template actions" items={menuItems} />}
            </div>
          )}
        </div>
        {ready && recordScope && (
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-secondary text-ink-muted">
            <RecordScopeSelect
              value={shownScope} disabled={recordScope.disabled || editorReadOnly || snap.editingBlockedReason !== null}
              onChange={recordScope.onChange}
            />
          </div>
        )}
      </header>

      {/* ── Schema list / states, and the panel's toast over their bottom edge: clear of the conversation and the footer
          below, and not scrolling away with the fields. ── */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div ref={scrollRef} className="scrollbar-subtle min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {historyError && <p role="alert" className="mb-2 text-xs text-danger [overflow-wrap:anywhere]">{historyError}</p>}
          {snap.historicalPreview && (
            // A column: the text reads across the panel and the commands wrap beneath it, at the 264px rail too.
            <div
              className="mb-3 flex flex-col gap-2 rounded-md border border-accent/30 bg-accent-ghost px-3 py-2"
              role="status"
            >
              <p className="min-w-0 text-compact text-ink">
                Viewing historical Template Revision{' '}
                {snap.historicalPreview.revisionNumber}. This preview is read-only.
              </p>
              <div className="flex flex-wrap gap-1.5">
                <Button onClick={() => schema.closeHistoricalPreview()}>Close preview</Button>
                {snap.extractableSchemaRevisionId && snap.extractableSchemaRevisionId !== snap.historicalPreview.schemaRevisionId && (
                  <Button
                    variant="secondary"
                    onClick={() => openRevisionDiff(snap.historicalPreview!.schemaRevisionId, snap.extractableSchemaRevisionId!)}
                  >
                    Compare with current
                  </Button>
                )}
                <Button variant="positive" disabled={creatingFromHistory} onClick={() => void createFromHistory()}>
                  Create Current Template Revision
                </Button>
              </div>
            </div>
          )}
          {ready && !editorReadOnly && snap.noteRewrites?.length > 0 && (
            <section aria-label="Suggested field notes" className="mb-3 space-y-3 rounded-md border border-line p-3 text-compact">
              <h3 className="m-0 font-semibold">Suggested field notes</h3>
              <p>Your notes stay in use until you accept a suggestion.</p>
              {snap.noteRewrites.map(rewrite => (
                <fieldset key={rewrite.id} className="min-w-0 space-y-2 border-0 p-0 [overflow-wrap:anywhere]"
                  disabled={Boolean(snap.useBlockedReason) || snap.save?.status === 'conflict'}>
                  <legend className="font-semibold">{rewrite.path.join(' › ')}</legend>
                  <p className="whitespace-pre-wrap"><strong>Current</strong> {rewrite.original}</p>
                  <p className="whitespace-pre-wrap"><strong>Suggested</strong> {rewrite.proposed}</p>
                  <div className="flex flex-wrap gap-2">
                    <Button onClick={() => schema.resolveNoteRewrite(rewrite, 'discard')}>Keep my note</Button>
                    <Button variant="positive" onClick={() => schema.resolveNoteRewrite(rewrite, 'accept')}>Accept suggestion</Button>
                  </div>
                </fieldset>
              ))}
            </section>
          )}
          {ready && snap.generating && (
            <div className="mb-3 flex items-center justify-between gap-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2" role="status">
              <p className="text-compact text-ink">
                {snap.committingGeneration
                  ? 'Saving the generated template…'
                  : 'Regenerating. The current saved template remains available.'}
              </p>
              <Button variant="danger" disabled={Boolean(snap.committingGeneration)} onClick={() => schema.cancelGeneration()}>Stop</Button>
            </div>
          )}
          {ready && snap.sourceCoverage && snap.sourceCoverage.sourceRepresentationRevisionId === sourceRepresentationId && (
            <div className="mb-3 rounded-md border border-line px-3 py-2" role="note">
              <p className="text-compact text-ink-muted [overflow-wrap:anywhere]">{sourceCoverageNotice(snap.sourceCoverage)}</p>
            </div>
          )}
          {ready && snap.generationError && (
            <div className="mb-3 rounded-md border border-danger/30 bg-danger-soft px-3 py-2" role="alert">
              <p className="text-compact text-danger [overflow-wrap:anywhere]">Regeneration failed: {snap.generationError} The current saved template is unchanged.</p>
            </div>
          )}
          {snap.cancellationError && (
            <div className="mb-3 rounded-md border border-danger/30 bg-danger-soft px-3 py-2" role="alert">
              <p className="text-compact text-danger [overflow-wrap:anywhere]">{snap.cancellationError}</p>
            </div>
          )}
          {snap.save?.status === 'conflict' && (
            <div
              className="mb-2 flex flex-col gap-1.5 rounded-md border border-danger/30 bg-danger-soft px-3 py-2"
              role="alert"
            >
              <div className="flex items-center justify-between gap-3">
                <p className="text-compact text-danger">
                  The Current Template Revision changed elsewhere.
                </p>
                <button
                  className="min-h-6 shrink-0 cursor-pointer rounded-md border border-danger/40 bg-surface px-2 py-1 text-compact font-semibold text-danger outline-none hover:bg-danger-soft disabled:cursor-default disabled:opacity-50"
                  type="button"
                  disabled={reloadingConflict}
                  onClick={() => void reloadConflict()}
                >
                  {reloadingConflict ? 'Reloading…' : 'Reload Current Template Revision'}
                </button>
              </div>
              {reloadConflictError && (
                <p className="text-compact text-danger [overflow-wrap:anywhere]">
                  {reloadConflictError}
                </p>
              )}
            </div>
          )}
          {instructing ? (
            // Before the first schema the panel is the conversation: what should steer generation, then Generate
            // schema. Generating is the panel's one way in; a codebook import is chosen a step earlier, on the
            // Schemas tab, and what a record is gets said here.
            // With nothing said yet, Generate schema stands alone at the body's centre; after instructions it follows them.
            // Docked, the conversation and Generate schema live in the rail's chat; the body only points there.

              <div className="flex min-h-full flex-col justify-center gap-2">
                {snap.view === 'empty' ? (
                  <p className="mx-auto max-w-[34ch] text-center text-secondary leading-relaxed text-ink-muted">
                    Ask about the document or say what to extract in the chat below, then generate the template there.
                  </p>
                ) : (
                  <div className="flex flex-col items-start gap-2 rounded-md border border-danger/30 bg-danger-soft px-3 py-2" role="alert">
                    <p className="text-compact leading-snug text-danger [overflow-wrap:anywhere]">{snap.generationError}</p>
                  </div>
                )}
              </div>
          ) : (
            <>
              {snap.view === 'empty' && <EmptyState title="No template yet" />}
              {snap.view === 'failed' && (
                <div className="rounded-xl border border-dashed border-danger/40 px-4 py-6 text-center">
                  <p className="text-content leading-snug text-danger [overflow-wrap:anywhere]">{snap.generationError}</p>
                </div>
              )}
            </>
          )}
          {snap.view === 'empty' && mutationError && (
            <p className="mt-2 text-compact font-semibold text-danger [overflow-wrap:anywhere]" role="alert">{mutationError}</p>
          )}

          {snap.view === 'generating' && <WorkingIndicator committing={Boolean(snap.committingGeneration)} onStop={() => schema.cancelGeneration()} />}

          {ready && !snap.historicalPreview && view === 'code' && <div><pre className="overflow-x-auto whitespace-pre rounded border border-line p-2 font-mono text-compact">{templateCode(snap.draft!)}</pre>{!editorReadOnly && <Button className="mt-2" disabled={snap.editingBlockedReason !== null} onClick={startCodeEdit}>Edit</Button>}</div>}
          {jsonEditMode && <ModalDialog className="m-auto w-[90vw] max-w-5xl rounded-card border border-line bg-surface p-4 text-ink" ariaLabel="Edit template code" dismissDisabled onDismiss={cancelEdit}>
            <h3>Edit template code</h3>
            <p className="mt-1 text-secondary text-ink-muted">The complete definition includes field notes and source rules. Keep each existing field’s ID when editing it.</p>
            <label htmlFor={codeInputId}>Template code</label>
            <textarea id={codeInputId} aria-label="Template code" autoFocus spellCheck={false} wrap="off" className="my-3 h-[60vh] w-full overflow-x-auto whitespace-pre border border-line bg-canvas p-2 font-mono text-secondary" value={jsonDraft} onChange={e => inputHandle?.update(e.target.value)} />
            {jsonEditError && <p role="alert">{jsonEditError}</p>}
            <Button variant="positive" onClick={saveEdit}>Save</Button><Button onClick={cancelEdit}>Cancel</Button>
          </ModalDialog>}

          {/* A replaced field's stale input stays reachable for copying even when its row no longer exists. */}
          {fields.staleInput}
          {snap.historicalPreview && <SchemaDefinitionBody view={view} definition={snap.historicalPreview} recordScope={snap.historicalPreview.recordScope} />}
          {ready && !snap.historicalPreview && view === 'fields' && (
            <>
              <div className="mb-3 block">
                <span className="text-compact font-semibold text-ink-muted">What one record is</span>
                {snap.input?.kind === 'description' ? <>
                  <textarea id={descriptionInputId} ref={descriptionRef} aria-label="What one record is" autoFocus className="mt-1 block w-full resize-none rounded-[3px] border border-line bg-transparent px-2 py-1 text-secondary leading-relaxed text-ink outline-none focus:border-line-strong" rows={DESCRIPTION_ROWS.min} value={recordDescriptionDraft} onChange={event => inputHandle?.update(event.target.value)} />
                  {editingError && <p role="alert">{editingError}</p>}
                  <Button variant="positive" onClick={saveEdit}>Save</Button><Button onClick={cancelEdit}>Cancel</Button>
                </> : proposalReview.pending?.recordDescription ? (
                  <div className="mt-1 rounded-[3px] border border-accent/40 bg-accent-ghost px-2.5 py-2 text-secondary">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1 space-y-1 [overflow-wrap:anywhere]">
                        {proposalReview.pending.recordDescription.before && (
                          <p className="m-0 text-compact text-ink-muted line-through">
                            {proposalReview.pending.recordDescription.before}
                          </p>
                        )}
                        <p className="m-0 text-secondary text-ink">
                          {proposalReview.pending.recordDescription.after}
                        </p>
                      </div>
                      {proposalReview.toggleRecordDescription && (
                        <button
                          type="button"
                          aria-pressed={proposalReview.acceptedRecordDescription ?? true}
                          aria-label={proposalReview.acceptedRecordDescription === false ? 'Accept proposed record description' : 'Reject proposed record description'}
                          onClick={proposalReview.toggleRecordDescription}
                          className="shrink-0 cursor-pointer rounded border border-line bg-surface px-2 py-0.5 text-compact font-semibold text-ink hover:bg-surface-muted"
                        >
                          {proposalReview.acceptedRecordDescription === false ? 'Skipped' : 'Accepted'}
                        </button>
                      )}
                    </div>
                  </div>
                ) : <button type="button" aria-label="Edit description" disabled={editDisabled} onClick={editDescription}
                  className="mt-1 block min-h-9 w-full cursor-text rounded-[3px] text-left text-secondary [overflow-wrap:anywhere] outline-none hover:bg-surface-muted focus-visible:ring-1 focus-visible:ring-accent disabled:cursor-default">
                  {recordDescriptionDraft || 'Describe the record this template extracts…'}
                </button>}
              </div>
              {fields.list}
            </>
          )}
        </div>
        {fields.toast}
      </div>

      {/* ── Footer ── */}
      <footer className="flex min-h-10 shrink-0 items-center justify-between gap-2 border-t border-line px-4 py-2 text-compact text-ink-faint">
        {snap.view === 'generating' && (
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className="size-1.5 animate-pulse rounded-full bg-stale" />
            Producing template from the document…
          </span>
        )}
        {snap.view === 'empty' && onGenerateInstructions && 'Generate the template from the document to continue'}
        {snap.view === 'failed' && 'Generation failed'}
        {/* Status text only: the save's alert and Retry belong to the host beside its run controls, reachable with the
            Schema tab hidden. */}
        {ready && <SchemaSaveStatus save={snap.save} showSaved retry={false} onRetry={() => void schema.flush().catch(() => undefined)} />}
      </footer>

      <SchemaImport
        schema={schema}
        disabled={importDisabled}
        open={importOpen}
        onClose={() => setImportOpen(false)}
        previewWorkbook={previewWorkbook}
        onImported={() => {
          if (!schemaName) void renameNewSchema(defaultSchemaName(sourceDocumentName))
        }}
      />
      {historyOpen && (
        <ModalDialog className={dialogCls} ariaLabel="Template history" onDismiss={() => setHistoryOpen(false)}>
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-secondary font-semibold text-ink">Template history</h3>
            {snap.history.length >= 2 && (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  const currentId = snap.extractableSchemaRevisionId ?? snap.history[0]!.schemaRevisionId
                  const previousId =
                    snap.history.find((rev) => rev.schemaRevisionId !== currentId)?.schemaRevisionId ?? currentId
                  openRevisionDiff(previousId, currentId)
                }}
              >
                Compare revisions
              </Button>
            )}
          </div>
          <div className="scrollbar-subtle mt-2 max-h-80 divide-y divide-line overflow-y-auto">
            {snap.history.map((revision) => {
              const isCurrent = revision.revisionNumber === snap.currentRevisionNumber
              const currentId = snap.extractableSchemaRevisionId ?? snap.history[0]?.schemaRevisionId
              return (
                <div key={revision.schemaRevisionId} className="flex items-center gap-2 py-1">
                  <button
                    type="button"
                    className="min-w-0 flex-1 rounded-md px-2 py-1.5 text-left outline-none hover:bg-accent-ghost focus-visible:bg-accent-ghost"
                    aria-label={`Revision ${revision.revisionNumber}${isCurrent ? ' · Current' : ''}: ${revision.summary}`}
                    disabled={creatingFromHistory || snap.previewingRevisionId !== null}
                    onClick={() => void previewHistory(revision)}
                  >
                    <span className="block text-secondary font-semibold text-ink">
                      Revision {revision.revisionNumber}{isCurrent ? ' · Current' : ''}
                    </span>
                    <span className="block text-compact text-ink-muted [overflow-wrap:anywhere]">{revision.origin} · {revision.summary}</span>
                    <span className="block text-overline text-ink-faint">{new Date(revision.createdAt).toLocaleString()}</span>
                  </button>
                  {!isCurrent && currentId && (
                    <Button
                      size="sm"
                      variant="secondary"
                      aria-label={`Compare revision ${revision.revisionNumber} with current`}
                      onClick={() => openRevisionDiff(revision.schemaRevisionId, currentId)}
                    >
                      Compare
                    </Button>
                  )}
                </div>
              )
            })}
          </div>
        </ModalDialog>
      )}
      {comparingRevisions && (
        <SchemaRevisionDiffView
          projectContextId={schema.operationScope()?.projectContextId}
          extractionSchemaId={snap.extractionSchemaId}
          revisions={snap.history}
          initialFromRevisionId={comparingRevisions.from}
          initialToRevisionId={comparingRevisions.to}
          currentRevision={
            snap.extractableSchemaRevisionId && snap.currentRevisionNumber
              ? {
                  schemaRevisionId: snap.extractableSchemaRevisionId,
                  extractionSchemaId: snap.extractionSchemaId ?? undefined,
                  revisionNumber: snap.currentRevisionNumber,
                  recordScope: snap.recordScope,
                  definition: snap.draft,
                }
              : null
          }
          layout="wide"
          loadRevision={schema.readRevision}
          onClose={() => setComparingRevisions(null)}
        />
      )}
      {confirmingDeleteSchema && (
        <ModalDialog className={dialogCls} ariaLabel="Clear current template" onDismiss={() => setConfirmingDeleteSchema(false)}>
          <p className="text-secondary font-semibold text-ink">Clear current template?</p>
          <p className="mt-1 text-compact leading-relaxed text-ink-muted">
            This clears the current template. In batch preparation it saves empty fields and keeps the record description and scope. Saved Template Revisions remain in history.
          </p>
          <div className="mt-3 flex justify-end gap-2">
            <Button onClick={() => setConfirmingDeleteSchema(false)}>Cancel</Button>
            {/* A clear the workspace refuses keeps the dialog open; a clear it accepts resets the editor, closing it. */}
            <Button variant="danger" onClick={() => void deleteSchema()}>Clear template</Button>
          </div>
        </ModalDialog>
      )}

      {fields.dragOverlay}
    </div>
  )
}

export default SchemaPanel
