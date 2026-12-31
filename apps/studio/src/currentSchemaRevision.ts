import {
  schemaDefinitionSchema,
  enumerateFieldPaths,
  type FieldNote,
  type RecordScope,
  type SchemaDefinition,
  type SchemaNode,
} from 'extraction/schema'
import type {
  SchemaRevision,
  SchemaRevisionSummary,
} from '../shared/schemaRevision.contract'
import {
  createSchemaSaveCoordinator,
  type AcknowledgedSchemaRevision,
  type ReconcilableServerRevision,
  type SchemaSaveCoordinator,
  type SchemaSaveState,
} from './schemaSaveCoordinator'
import { newSchemaTreeViolation } from './schemaEditorTree'
import { sameSchemaDefinition } from './schemaDefinitionEquality'
import { SchemaRevisionConflictError, trackSchemaWrite } from './schemaRevisions'
import { generatedDefinition, normalizeSchemaDefinition, type NoteRewrite } from '../shared/generatedSchema'
import { preserveNodeIdsFromBase } from '../shared/schemaChanges'
import type { SchemaModelContext } from './api'
import type { SourceCoverage } from '../shared/schemaSuggestionSource.contract'
import { RECORD_SCOPE_WORDS } from '../shared/recordScopeWords'

// ────────────────────────────────────────────────────────────────────────────
// Persistence port
// ────────────────────────────────────────────────────────────────────────────

/** Durable capabilities supplied by the application's revision adapter. A new schema has no first revision yet. */
export type SchemaEditorPersistence = {
  /** Omitted coverage inherits the saved revision's declaration; replacements declare their own. */
  edit(definition: SchemaDefinition, sourceCoverage?: SourceCoverage | null, recordScope?: RecordScope | null): void
  /** Reads any pending wholesale-replacement sourceCoverage queued on the persistence adapter. */
  pendingSourceCoverage?(): { sourceCoverage: SourceCoverage | null } | null
  /** Restores only the pending wholesale-replacement sourceCoverage declaration (without replacing the current draft). */
  restorePendingSourceCoverage?(pendingCoverage: { sourceCoverage: SourceCoverage | null } | null): void
  /** Restores an unsaved local draft and its exact prior pending sourceCoverage declaration (without injecting null). */
  restoreEdit?(
    definition: SchemaDefinition,
    pendingCoverage: { sourceCoverage: SourceCoverage | null } | null,
    recordScope?: RecordScope | null,
  ): void
  setRecordScope(recordScope: RecordScope): void
  extractionSchemaId(): string | null
  projectContextId(): string
  initialize(definition: SchemaDefinition, signal?: AbortSignal, sourceCoverage?: SourceCoverage | null, recordScope?: RecordScope): Promise<SchemaRevision>
  flush(): Promise<AcknowledgedSchemaRevision | null>
  saveState(): SchemaSaveState | null
  reloadCurrent(freshRevision?: AcknowledgedSchemaRevision): AcknowledgedSchemaRevision | null
  reconcile?(
    serverRevision: ReconcilableServerRevision,
    options?: {
      localDraft?: { definition: SchemaDefinition; recordScope: RecordScope | null } | null
      forceConflict?: boolean
      allowSchemaSwitch?: boolean
    },
  ): 'adopted' | 'conflict' | 'noop'
  reset?(): void
  markDeletedError?(error: Error): void
  editGeneration?(): number
  acknowledgedGeneration?(): number
  waitForInFlight?(): Promise<void> | null
  fetchCurrent?(
    signal?: AbortSignal,
  ): Promise<{ revision: ReconcilableServerRevision; name?: string | null } | null>
  modelContext(revision: PreparedSchema): SchemaModelContext
  listRevisions(limit: number, signal?: AbortSignal, beforeRevisionNumber?: number): Promise<SchemaRevisionSummary[]>
  getRevision(schemaRevisionId: string, signal?: AbortSignal): Promise<SchemaRevision>
  onChange(listener: () => void): () => void
  dispose(): void
}

export type PreparedSchema = Readonly<{
  extractionSchemaId: string
  schemaRevisionId: string
  recordScope: RecordScope | null
}>

/**
 * Durability over Extraction Schema revisions. Wraps the save coordinator
 * (debounce → optimistic-conflict-checked append) as an internal detail; the
 * Extraction Schema id arrives with the first revision when the scope starts
 * without one.
 */
export function durableSchemaPersistence(options: {
  projectContextId: string
  sourceRepresentationId?: () => string | undefined
  initial: AcknowledgedSchemaRevision | null
  debounceMs?: number
  /** `sourceCoverage` or `recordScope` omitted: the new revision inherits its head's (see `SchemaEditorPersistence.edit`). */
  append(
    extractionSchemaId: string,
    expectedRevisionNumber: number,
    definition: SchemaDefinition,
    sourceCoverage?: SourceCoverage | null,
    recordScope?: RecordScope,
  ): Promise<SchemaRevision>
  initialize(
    definition: SchemaDefinition,
    signal?: AbortSignal,
    sourceCoverage?: SourceCoverage | null,
    recordScope?: RecordScope,
  ): Promise<SchemaRevision>
  reconcileInitialization?(): Promise<SchemaRevision | null>
  fetchCurrent?(
    signal?: AbortSignal,
  ): Promise<{ revision: ReconcilableServerRevision; name?: string | null } | null>
  listRevisions(
    extractionSchemaId: string,
    limit: number,
    signal?: AbortSignal,
    beforeRevisionNumber?: number,
  ): Promise<SchemaRevisionSummary[]>
  getRevision(
    extractionSchemaId: string,
    schemaRevisionId: string,
    signal?: AbortSignal,
  ): Promise<SchemaRevision>
}): SchemaEditorPersistence {
  let extractionSchemaId = options.initial?.extractionSchemaId ?? null
  let uncertainInitialization = false
  let pendingConflict: {
    currentRevision: SchemaRevision
    attemptedDefinition: SchemaDefinition
    recordScope: RecordScope | null
    error: SchemaRevisionConflictError
  } | null = null
  let lastAttemptedInit: {
    definition: SchemaDefinition
    recordScope: RecordScope | null
  } | null = null
  let initializingPromise: Promise<void> | null = null
  let deletedError: Error | null = null
  const listeners = new Set<() => void>()
  function notify() {
    for (const listener of listeners) listener()
  }
  // A wholesale replacement's declaration, held until a save carries it: the save engine may merge later edits into
  // that save, and those edits derive from the replacement. Adopting the server's head drops it.
  let replacement: { sourceCoverage: SourceCoverage | null } | null = null
  // One append binding per coordinator; the Extraction Schema id arrives with
  // the first revision when the scope starts without one.
  const appendCurrent = async (expected: number, definition: SchemaDefinition, recordScope?: RecordScope) => {
    if (extractionSchemaId === null) throw new Error('No durable template is open.')
    const carried = replacement
    const saved = await options.append(extractionSchemaId, expected, definition, carried?.sourceCoverage, recordScope)
    if (replacement === carried) replacement = null
    return saved
  }
  const onCoordinatorChange = (state: SchemaSaveState) => {
    if (state.status === 'saved') replacement = null
    notify()
  }
  let coordinator: SchemaSaveCoordinator | null = options.initial
    ? createSchemaSaveCoordinator(options.initial, appendCurrent, options.debounceMs, onCoordinatorChange)
    : null
  function attach(revision: AcknowledgedSchemaRevision) {
    extractionSchemaId = revision.extractionSchemaId
    replacement = null
    pendingConflict = null
    uncertainInitialization = false
    deletedError = null
    coordinator = createSchemaSaveCoordinator(revision, appendCurrent, options.debounceMs, onCoordinatorChange)
  }
  return {
    modelContext(revision) {
      const sourceRepresentationRevisionId = options.sourceRepresentationId?.()
      return {
        projectContextId: options.projectContextId,
        extractionSchemaId: revision.extractionSchemaId,
        schemaRevisionId: revision.schemaRevisionId,
        ...(sourceRepresentationRevisionId ? { sourceRepresentationRevisionId } : {}),
      }
    },
    extractionSchemaId() {
      return extractionSchemaId
    },
    projectContextId() {
      return options.projectContextId
    },
    async initialize(definition, signal, sourceCoverage, recordScope) {
      if (coordinator) throw new Error('A durable template is already open.')
      lastAttemptedInit = { definition, recordScope: recordScope ?? null }
      const { promise: initDone, resolve: resolveInitDone } =
        Promise.withResolvers<void>()
      initializingPromise = initDone
      try {
        if (uncertainInitialization) {
          if (!options.reconcileInitialization) throw new Error('Reload the project to reconcile the uncertain template save.')
          const current = await options.reconcileInitialization()
          if (current) {
            if (!sameSchemaDefinition(current, definition)) {
              const conflictError = new SchemaRevisionConflictError(current)
              uncertainInitialization = false
              pendingConflict = {
                currentRevision: current,
                attemptedDefinition: definition,
                recordScope: recordScope ?? null,
                error: conflictError,
              }
              notify()
              throw conflictError
            }
            attach(current); notify(); return current
          }
          uncertainInitialization = false
        }
        try {
          const revision = await options.initialize(definition, signal, sourceCoverage, recordScope)
          attach(revision); notify(); return revision
        } catch (error) {
          if (error instanceof SchemaRevisionConflictError) {
            uncertainInitialization = false
            pendingConflict = {
              currentRevision: error.currentRevision,
              attemptedDefinition: definition,
              recordScope: recordScope ?? null,
              error,
            }
            notify()
            throw error
          }
          uncertainInitialization = true
          throw error
        }
      } finally {
        if (initializingPromise === initDone) initializingPromise = null
        resolveInitDone()
      }
    },
    edit(definition, sourceCoverage, recordScope) {
      if (!coordinator) return
      deletedError = null
      if (sourceCoverage !== undefined) {
        replacement = { sourceCoverage }
      } else if (
        coordinator.state.status === 'saved' ||
        (coordinator.state.status === 'error' && replacement?.sourceCoverage !== null) ||
        (replacement !== null &&
          coordinator.state.recordScope === coordinator.state.acknowledged.recordScope &&
          sameSchemaDefinition(coordinator.state.draft, coordinator.state.acknowledged))
      ) {
        replacement = null
      }
      coordinator.edit(definition, recordScope)
    },
    pendingSourceCoverage() {
      return replacement
    },
    restorePendingSourceCoverage(pendingCoverage) {
      replacement = pendingCoverage
    },
    editGeneration() {
      return coordinator?.editGeneration() ?? 0
    },
    acknowledgedGeneration() {
      return coordinator?.acknowledgedGeneration() ?? 0
    },
    restoreEdit(definition, pendingCoverage, recordScope) {
      if (!coordinator) return
      deletedError = null
      replacement = pendingCoverage
      coordinator.edit(definition, recordScope)
    },
    setRecordScope(recordScope) {
      if (!coordinator) return
      deletedError = null
      if (
        coordinator.state.status === 'saved' ||
        (replacement !== null &&
          coordinator.state.recordScope === coordinator.state.acknowledged.recordScope &&
          sameSchemaDefinition(coordinator.state.draft, coordinator.state.acknowledged))
      ) {
        replacement = null
      }
      coordinator.setRecordScope(recordScope)
    },
    flush() {
      if (!coordinator) return Promise.resolve(null)
      const staged = replacement
      return coordinator.flush().then((revision) => {
        if (coordinator?.state.status === 'saved' && replacement === staged) {
          replacement = null
        }
        return revision
      })
    },
    saveState() {
      if (deletedError) {
        if (coordinator) {
          return { ...coordinator.state, status: 'error', error: deletedError }
        }
        if (pendingConflict) {
          return {
            status: 'error',
            acknowledged: pendingConflict.currentRevision,
            draft: pendingConflict.attemptedDefinition,
            recordScope: pendingConflict.recordScope,
            error: deletedError,
          }
        }
      }
      if (coordinator) {
        return coordinator.state
      }
      if (pendingConflict) {
        return {
          status: 'conflict',
          acknowledged: pendingConflict.currentRevision,
          draft: pendingConflict.attemptedDefinition,
          recordScope: pendingConflict.recordScope,
          currentRevision: pendingConflict.currentRevision,
          error: pendingConflict.error,
        }
      }
      return null
    },
    reloadCurrent(freshRevision) {
      replacement = null
      deletedError = null
      if (!coordinator) {
        const target = freshRevision ?? pendingConflict?.currentRevision ?? null
        pendingConflict = null
        uncertainInitialization = false
        if (!target) return null
        attach(target)
        notify()
        return target
      }
      pendingConflict = null
      uncertainInitialization = false
      return coordinator.reloadCurrent(freshRevision)
    },
    reconcile(serverRevision, reconcileOptions) {
      if (coordinator) {
        if (serverRevision.extractionSchemaId !== extractionSchemaId) {
          if (
            reconcileOptions?.allowSchemaSwitch &&
            !reconcileOptions.forceConflict &&
            coordinator.state.status === 'saved' &&
            !coordinator.waitForInFlight()
          ) {
            attach(serverRevision)
            notify()
            return 'adopted'
          }
          return 'noop'
        }
        const outcome = coordinator.reconcile(serverRevision, {
          forceConflict: reconcileOptions?.forceConflict,
        })
        if (outcome === 'adopted') deletedError = null
        return outcome
      }
      if (pendingConflict) {
        if (
          pendingConflict.currentRevision.schemaRevisionId === serverRevision.schemaRevisionId &&
          (serverRevision.stabilisedAt === undefined ||
            (pendingConflict.currentRevision.stabilisedAt ?? null) === serverRevision.stabilisedAt)
        ) {
          return 'noop'
        }
        pendingConflict = {
          ...pendingConflict,
          currentRevision: serverRevision as SchemaRevision,
          error: new SchemaRevisionConflictError(serverRevision as SchemaRevision),
        }
        notify()
        return 'conflict'
      }
      if (reconcileOptions?.localDraft || reconcileOptions?.forceConflict) {
        const error = new SchemaRevisionConflictError(serverRevision as SchemaRevision)
        pendingConflict = {
          currentRevision: serverRevision as SchemaRevision,
          attemptedDefinition:
            reconcileOptions?.localDraft?.definition ??
            lastAttemptedInit?.definition ?? {
              recordDescription: '',
              schemaNodes: [],
            },
          recordScope:
            reconcileOptions?.localDraft?.recordScope ??
            lastAttemptedInit?.recordScope ??
            null,
          error,
        }
        uncertainInitialization = false
        notify()
        return 'conflict'
      }
      attach(serverRevision)
      notify()
      return 'adopted'
    },
    reset() {
      coordinator = null
      extractionSchemaId = null
      pendingConflict = null
      uncertainInitialization = false
      deletedError = null
      replacement = null
      lastAttemptedInit = null
      notify()
    },
    markDeletedError(error) {
      deletedError = error
      notify()
    },
    waitForInFlight() {
      return initializingPromise ?? coordinator?.waitForInFlight() ?? null
    },
    fetchCurrent: options.fetchCurrent,
    listRevisions(limit, signal, beforeRevisionNumber) {
      if (extractionSchemaId === null) return Promise.resolve([])
      return options.listRevisions(extractionSchemaId, limit, signal, beforeRevisionNumber)
    },
    getRevision(schemaRevisionId, signal) {
      if (extractionSchemaId === null)
        return Promise.reject(new Error('No durable template is open.'))
      return options.getRevision(extractionSchemaId, schemaRevisionId, signal)
    },
    onChange(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    dispose() {
      const pendingWrite = coordinator?.disposeWithPromise() ?? null
      if (pendingWrite) void trackSchemaWrite(options.projectContextId, pendingWrite)
      coordinator = null
      pendingConflict = null
      deletedError = null
      listeners.clear()
    },
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Controller
// ────────────────────────────────────────────────────────────────────────────

export type SchemaMutationResult =
  | { ok: true }
  | { ok: false; reason: 'no-draft' }
  | { ok: false; reason: 'duplicate-name'; duplicateName: string }
  | { ok: false; reason: 'validation'; message: string }

export type SchemaProposalValidity = { ok: true } | { ok: false; reason: 'stale' | 'blocked'; message: string }
export type SchemaProposalHandle = {
  release(): void
  validity(): SchemaProposalValidity
  apply(
    mutator: (nodes: SchemaNode[]) => SchemaNode[],
    message: string,
    recordDescription?: string,
  ): SchemaMutationResult | Exclude<SchemaProposalValidity, { ok: true }>
}

export type SchemaLocalInput = {
  id: symbol
  kind: 'field' | 'description' | 'json'
  value: string
  error: string | null
  stale: boolean
}
export type SchemaInputHandle = {
  update(value: string): void
  save(): boolean
  cancel(): void
}

export type SchemaEditorSnapshot = {
  /** What the editor body renders: ungenerated / producing / failed / editing. */
  input: SchemaLocalInput | null
  useBlockedReason: string | null
  editingBlockedReason: string | null
  view: 'empty' | 'loading' | 'generating' | 'failed' | 'editing'
  /** Generation can run while the acknowledged current draft stays mounted. */
  generating: boolean
  /** True once model generation has finished and the generated revision is committing to persistence (Stop disabled). */
  committingGeneration?: boolean
  /** A recovered template is being saved. A manual edit can still supersede it. */
  restoringGeneration?: boolean
  generationError: string | null
  /** A failed Stop or dismissal can leave the generation available on reload. */
  cancellationError: string | null
  /** Proposed rewrites of existing field notes are kept outside the extractable draft. */
  noteRewrites: readonly NoteRewrite[]
  /** Identifies an offer made between recovery polls, even if it has already been dismissed. */
  presentedOperation?: Readonly<{ workflowId: string; baseSchemaRevisionId: string | null }>
  /** Editor payload; null until the first generation or adoption. */
  draft: SchemaDefinition | null
  /** Increments for every whole-draft mutation, including description edits. */
  draftVersion: number
  /** Increments on whole-draft replacement and reset, invalidating gestures and local authority. */
  replacementVersion: number
  /** A newly generated or imported template can prompt review. Merely opening one cannot. */
  generatedReplacement?: boolean
  /** Durable save lifecycle; null before the first revision. */
  save: SchemaSaveState | null
  history: SchemaRevisionSummary[]
  /** Identity of the durable Extraction Schema once one exists. */
  extractionSchemaId: string | null
  /** Revision number the history drawer marks as Current. */
  currentRevisionNumber: number | undefined
  /**
   * The saved Schema Revision currently safe to use for Extraction. Null while
   * the visible editor draft differs from the acknowledged revision.
   */
  extractableSchemaRevisionId: string | null
  creatingFromRevisionId: string | null
  previewingRevisionId: string | null
  historicalPreview: SchemaRevision | null
  schemaName?: string | null
  /** Source ranges the suggestion did not read. Accepted edits and recovered edits retain their saved provenance;
   * generation, import and History replacement declare their own provenance in persistence. */
  sourceCoverage: Extract<SourceCoverage, { complete: false }> | null
  /**
   * The definition's Article/Catalog choice (`document` / `records`): the one the next save declares, else the
   * acknowledged revision's; before the first revision, the choice its initialization will declare. Null when none is
   * chosen (a legacy revision or a new schema): a run needs a choice first.
   */
  recordScope: RecordScope | null
}

/** Keep a partial decision across a reload in this tab. The saved template
 * is unchanged. The only persisted data is a list of positions on its fixed
 * base revision, never the field names or the text of either note. */
function noteDecisions(workflowId: string, base: SchemaDefinition) {
  const key = `free:kept-notes:${workflowId}`
  const positions = new Map(enumerateFieldPaths(base.schemaNodes).map(({ id }, index) => [id, index]))
  const kept = new Set<number>()
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(key) ?? '[]')
    if (Array.isArray(saved)) for (const index of saved) {
      if (Number.isSafeInteger(index) && index >= 0 && index < positions.size) kept.add(index)
    }
  } catch { /* Storage is optional. The researcher's text is in the saved revision. */ }
  return {
    kept: (id: string) => kept.has(positions.get(id) ?? -1),
    keep(id: string) {
      const index = positions.get(id)
      if (index === undefined) return
      kept.add(index)
      try { sessionStorage.setItem(key, JSON.stringify([...kept])) } catch { /* storage unavailable */ }
    },
    clear() {
      try { sessionStorage.removeItem(key) } catch { /* storage unavailable */ }
    },
  }
}

export type SchemaEditorController = {
  inputHandle(): SchemaInputHandle | null
  beginInput(kind: SchemaLocalInput['kind'], value: string, commit: (value: string) => SchemaDefinition): SchemaInputHandle
  prepareUse(): Promise<PreparedSchema>
  markProposal(base?: { draftVersion: number; schemaRevisionId: string | null; workflowId?: string | null }): SchemaProposalHandle
  snapshot(): SchemaEditorSnapshot
  subscribe(listener: () => void): () => void

  /** Runs a generation; `cancel` is what a user's Stop calls on the server, before the wait ends. The request resolves
   *  the template and may declare what of the source the model read and the template's scalar field notes. */
  generate(
    request: (
      signal: AbortSignal,
      declareSourceCoverage: (coverage: SourceCoverage | null) => void,
      declareFieldDescriptions: (notes: readonly FieldNote[]) => void,
    ) => Promise<unknown>,
    options?: { cancel?: () => Promise<void>; discardRewrites?: (baseRevisionId: string) => Promise<void>; workflowId?: string },
  ): Promise<void>
  cancelGeneration(): void
  resolveNoteRewrite(rewrite: NoteRewrite, action: 'accept' | 'discard'): void
  /** The Project Context scope used to recover model operations after reload. */
  operationScope(): { projectContextId: string; extractionSchemaId: string | null }
  /** Saves a generation that finished while no tab waited for it, but only onto its base; true when it was saved. */
  restoreGeneration(
    template: unknown,
    baseSchemaRevisionId: string | null,
    sourceCoverage?: SourceCoverage | null,
    fieldDescriptions?: readonly FieldNote[],
    recordScope?: RecordScope | null,
    discardRewrites?: (baseRevisionId: string) => Promise<void>,
    workflowId?: string,
  ): Promise<boolean>

  confirmDefinition(definition: SchemaDefinition): Promise<void>
  commit(
    mutator: (nodes: SchemaNode[]) => SchemaNode[],
    message: string,
  ): SchemaMutationResult
  /** Replace an accepted payload (including recovered session drafts). */
  replaceDraft(definition: SchemaDefinition, message: string): void
  clearDraft(message: string): SchemaMutationResult
  /** Choose Article (`document`) or Catalog (`records`): saved as a new revision's record scope, or declared by the
   *  first revision when none exists yet. */
  setRecordScope(recordScope: RecordScope): void

  listOlderRevisions(beforeRevisionNumber: number, signal: AbortSignal): Promise<SchemaRevisionSummary[]>
  /** Open a read-only Historical Schema Revision. */
  previewHistoricalRevision(schemaRevisionId: string): Promise<SchemaRevision>
  closeHistoricalPreview(): void
  createCurrentRevisionFromHistory(
    schemaRevisionId: string,
  ): Promise<AcknowledgedSchemaRevision>

  /** Reads one Schema Revision through this controller's persistence adapter. */
  readRevision?: (schemaRevisionId: string, signal?: AbortSignal) => Promise<SchemaRevision>

  requestModelEdit(): Promise<SchemaModelContext>
  reloadCurrent(): AcknowledgedSchemaRevision | null
  reconcileServerState(
    incoming: (ReconcilableServerRevision & { name?: string | null }) | null,
    options?: { allowSchemaSwitch?: boolean },
  ): 'adopted' | 'conflict' | 'reset' | 'noop'
  waitForInFlight(): Promise<void> | null
  sync(): Promise<'adopted' | 'conflict' | 'reset' | 'noop'>
  reloadFromServer(): Promise<AcknowledgedSchemaRevision | null>
  flush(): Promise<AcknowledgedSchemaRevision | null>
  reset(): Promise<void>
  dispose(): void
}

export type TemplateRunBlocker = {
  kind:
    | 'historical-preview'
    | 'open-input'
    | 'generating'
    | 'applying-history'
    | 'busy'
    | 'conflict'
    | 'save-error'
    | 'no-template'
    | 'no-record-scope'
  message: string
}

export function templateRunBlocker(
  snap: SchemaEditorSnapshot,
): TemplateRunBlocker | null {
  if (snap.useBlockedReason !== null) {
    if (snap.historicalPreview !== null || snap.previewingRevisionId !== null) {
      return { kind: 'historical-preview', message: snap.useBlockedReason }
    }
    if (snap.input !== null) {
      return { kind: 'open-input', message: snap.useBlockedReason }
    }
    if (snap.generating) {
      return { kind: 'generating', message: snap.useBlockedReason }
    }
    if (snap.creatingFromRevisionId !== null) {
      return { kind: 'applying-history', message: snap.useBlockedReason }
    }
    return { kind: 'busy', message: snap.useBlockedReason }
  }
  if (snap.save?.status === 'conflict') {
    return {
      kind: 'conflict',
      message: 'The template changed elsewhere. Reload it first.',
    }
  }
  if (snap.save?.status === 'error') {
    return {
      kind: 'save-error',
      message:
        snap.save.error?.message ?? 'Template save failed. Retry saving first.',
    }
  }
  if (snap.draft === null) {
    return {
      kind: 'no-template',
      message: 'Create a template before running.',
    }
  }
  if (snap.recordScope === null) {
    return {
      kind: 'no-record-scope',
      message:
        'Choose whether each document is one record or many before running.',
    }
  }
  return null
}

export type InitialSchemaRevision = AcknowledgedSchemaRevision & {
  sourceCoverage?: SourceCoverage | null
  name?: string | null
}

export function schemaHeadChanged(prev: InitialSchemaRevision | null, next: InitialSchemaRevision) {
  return prev === null ||
    prev.extractionSchemaId !== next.extractionSchemaId ||
    prev.schemaRevisionId !== next.schemaRevisionId ||
    prev.revisionNumber !== next.revisionNumber ||
    prev.stabilisedAt !== next.stabilisedAt ||
    prev.name !== next.name
}

export function schemaEditorOptions(
  persistence: SchemaEditorPersistence, initial: InitialSchemaRevision | null, onCommitMessage?: (message: string) => void,
): Parameters<typeof createSchemaEditorController>[1] {
  return {
    initialDraft: initial
      ? {
          recordDescription: initial.recordDescription,
          schemaNodes: initial.schemaNodes,
        }
      : null,
    initialRevisionNumber: initial?.revisionNumber,
    initialExtractableRevisionId: initial?.schemaRevisionId ?? null,
    initialSchemaName: initial?.name ?? null,
    initialSourceCoverage: initial?.sourceCoverage ?? null,
    onCommitMessage,
    readRevision: persistence.getRevision
      ? (schemaRevisionId, signal) => persistence.getRevision!(schemaRevisionId, signal)
      : undefined,
  }
}

export function createSchemaEditorController(
  persistence: SchemaEditorPersistence,
  options: {
    initialDraft?: SchemaDefinition | null
    /** Acknowledged revision number at construction, for history marking. */
    initialRevisionNumber?: number
    initialExtractableRevisionId?: string | null
    initialSchemaName?: string | null
    /** Seed for the drawer before the first async reload lands. */
    initialHistory?: SchemaRevisionSummary[]
    /** Routes each committed mutation message (toasts, logs). */
    onCommitMessage?: (message: string) => void
    historyLimit?: number
    /** The declaration saved with the revision the editor opens on (`initialDraft`); null when none was recorded. */
    initialSourceCoverage?: SourceCoverage | null
    fetchCurrent?: (
      signal?: AbortSignal,
    ) => Promise<{ revision: ReconcilableServerRevision; name?: string | null } | null>
    onServerHeadApplied?: (
      head: { revision: ReconcilableServerRevision; name?: string | null } | null,
      previousSchemaId: string | null,
    ) => void
    /** Optional revision reader exposed on the controller for diffing and run-template checks. */
    readRevision?: (schemaRevisionId: string, signal?: AbortSignal) => Promise<SchemaRevision>
  } = {},
): SchemaEditorController {
  const historyLimit = options.historyLimit ?? 20
  let draft = options.initialDraft
    ? normalizeSchemaDefinition(options.initialDraft)
    : null
  let generating = false
  let committingGeneration = false
  let restoringGeneration = false
  let generationError: string | null = null
  let cancellationError: string | null = null
  let generationAbort: AbortController | null = null
  let generationCancel: (() => Promise<void>) | null = null
  let creatingFromRevisionId: string | null = null
  let previewingRevisionId: string | null = null
  let historicalPreview: SchemaRevision | null = null
  let schemaName: string | null = options.initialSchemaName ?? null
  let history: SchemaRevisionSummary[] = options.initialHistory ?? []
  let historyAbort: AbortController | null = null
  const disposeAbort = new AbortController()
  let replacementVersion = 0
  let generatedVersion: number | null = null
  let draftVersion = 0
  let sourceCoverage: SourceCoverage | null = options.initialSourceCoverage ?? null
  /** The choice held for the first revision while no durable revision exists. */
  let pendingRecordScope: RecordScope | null = null
  let disposed = false

  let input: SchemaLocalInput | null = null
  let activeHandle: SchemaInputHandle | null = null
  let inputBaseVersion = 0
  let inputEpoch = 0
  let inputBaseScope: RecordScope | null = null
  let preparing = false
  let proposal: symbol | null = null
  let noteRewrites: readonly NoteRewrite[] = []
  let presentedOperation: SchemaEditorSnapshot['presentedOperation']
  let noteEpoch = 0

  // Only an unchanged revision can recover an already rejected generation.
  // Never remove it while another note still awaits a decision or a save.
  let pendingDiscard: { base: string; remove: (base: string) => Promise<void>; decisions?: ReturnType<typeof noteDecisions> } | null = null
  function offerRewrites(
    rewrites: readonly NoteRewrite[],
    base: string | null,
    remove?: (base: string) => Promise<void>,
    workflowId?: string,
  ) {
    noteRewrites = rewrites
    noteEpoch = replacementVersion
    pendingDiscard = rewrites.length && base && remove && base === currentExtractableRevisionId()
      ? { base, remove } : null
    if (pendingDiscard && workflowId && draft) {
      const decisions = noteDecisions(workflowId, draft)
      pendingDiscard.decisions = decisions
      noteRewrites = rewrites.filter(rewrite => !decisions.kept(rewrite.id))
    }
  }

  function pruneRewrites() {
    if (!noteRewrites.length) return
    if (!draft || noteEpoch !== replacementVersion || disposed) {
      noteRewrites = []
      pendingDiscard = null
      return
    }
    const fields = new Map(enumerateFieldPaths(draft.schemaNodes).map(field => [field.id, field]))
    const before = noteRewrites.length
    noteRewrites = noteRewrites.filter(rewrite => {
      const field = fields.get(rewrite.id)
      return field && !field.node.descriptionSource && field.node.description === rewrite.original &&
        JSON.stringify(field.path) === JSON.stringify(rewrite.path)
    })
    // Accepting a rewrite or manually editing its field takes the save path.
    if (before !== noteRewrites.length) pendingDiscard = null
  }
  let previewRequest = 0
  let pendingAdoption: {
    signal?: AbortSignal
    prevPendingCoverage: { sourceCoverage: SourceCoverage | null } | null
    definition: SchemaDefinition
    manualSupersede: boolean
  } | null = null
  function currentScope() {
    const save = persistence.saveState()
    return save ? save.recordScope : pendingRecordScope
  }
  function currentExtractableRevisionId(): string | null {
    const save = persistence.saveState() ?? null
    return save !== null &&
      save.status !== 'conflict' &&
      save.status !== 'error' &&
      draft !== null &&
      creatingFromRevisionId === null &&
      save.recordScope === save.acknowledged.recordScope &&
      sameSchemaDefinition(draft, save.acknowledged)
      ? save.acknowledged.schemaRevisionId
      : null
  }
  function inputIsStale() {
    return input !== null && (input.stale || inputEpoch !== replacementVersion || inputBaseScope !== currentScope() || !draft || inputBaseVersion !== draftVersion)
  }
  function blocked() {
    return disposed ? 'This editor is closed.' : input ? 'Save or Cancel the open edit first.'
      : preparing ? 'The template is being prepared; try again.'
      : committingGeneration ? 'Saving the generated template.'
      : historicalPreview || previewingRevisionId ? 'Close the historical preview first.'
      : creatingFromRevisionId ? 'A historical revision is being applied.'
      : proposal ? 'Apply or discard the pending proposal first.' : null
  }
  function writable() {
    const reason = blocked()
    if (reason) throw new Error(reason)
  }
  const listeners = new Set<() => void>()
  let snapshot: SchemaEditorSnapshot = buildSnapshot()

  function buildSnapshot(): SchemaEditorSnapshot {
    const save = persistence.saveState() ?? null
    return {
      input: input ? { ...input, stale: inputIsStale() } : null,
      editingBlockedReason: blocked(),
      useBlockedReason: blocked() ?? (generating ? 'Wait for template generation.' : null),
      view:
        draft !== null
          ? 'editing'
          : generating
            ? 'generating'
            : generationError !== null
              ? 'failed'
              : 'empty',
      generating,
      committingGeneration,
      restoringGeneration,
      generationError,
      cancellationError,
      noteRewrites,
      ...(presentedOperation && { presentedOperation }),
      draft,
      draftVersion,
      replacementVersion,
      generatedReplacement: generatedVersion === replacementVersion,
      save,
      history,
      extractionSchemaId: persistence.extractionSchemaId() ?? null,
      currentRevisionNumber:
        save?.acknowledged.revisionNumber ?? options.initialRevisionNumber,
      extractableSchemaRevisionId: currentExtractableRevisionId(),
      creatingFromRevisionId,
      previewingRevisionId,
      historicalPreview,
      schemaName,
      sourceCoverage:
        sourceCoverage?.complete === false
          ? sourceCoverage
          : null,
      recordScope: draft !== null && save ? save.recordScope : pendingRecordScope,
    }
  }
  function publish() {
    pruneRewrites()
    if (input && inputIsStale()) input = { ...input, stale: true }
    snapshot = buildSnapshot()
    for (const listener of listeners) listener()
  }

  function applyDraft(definition: SchemaDefinition, message: string) {
    // The draft has drifted from the acknowledged revision, so the accepted
    // result pin drops until the save engine acknowledges again.
    // If a wholesale regeneration/import commit is still un-adopted, drop its staged
    // replacement coverage before saving a manual edit to the visible draft (Round 19 #8).
    if (pendingAdoption !== null) {
      pendingAdoption.manualSupersede = true
      persistence.restorePendingSourceCoverage?.(pendingAdoption.prevPendingCoverage)
    }
    // Start persistence.edit BEFORE publishing so subscribers never observe
    // an updated draft with a stale 'saved' status on the previous revision.
    historicalPreview = null
    draft = definition
    draftVersion += 1
    persistence.edit(definition)
    publish()
    // An empty label is a caller that shows its own notice (the field-row delete and its Undo).
    if (message) options.onCommitMessage?.(message)
  }

  function definitionProblems(definition: SchemaDefinition): Map<string, string> {
    const parsed = schemaDefinitionSchema.safeParse(definition)
    if (parsed.success) return new Map()
    return new Map(parsed.error.issues.map(issue => {
      let current: unknown = definition
      const path = issue.path.map(part => {
        const value: unknown = current && typeof current === 'object' ? (current as Record<PropertyKey, unknown>)[part] : undefined
        current = value
        return typeof part === 'number' && value && typeof value === 'object' && 'id' in value ? String(value.id) : String(part)
      })
      return [`${path.join('/')}:${issue.code}:${issue.message}`, issue.message]
    }))
  }

  function mutate(
    mutator: (nodes: SchemaNode[]) => SchemaNode[],
    message: string,
    nextRecordDescription?: string,
  ): SchemaMutationResult {
    if (!draft) return { ok: false, reason: 'no-draft' }
    const nextNodes = mutator(draft.schemaNodes)
    const fields = enumerateFieldPaths(nextNodes)
    if (new Set(fields.map(field => field.id)).size !== fields.length) return { ok: false, reason: 'no-draft' }
    const violation = newSchemaTreeViolation(draft.schemaNodes, nextNodes)
    if (violation) return violation.reason === 'duplicate-name'
      ? { ok: false, reason: 'duplicate-name', duplicateName: violation.duplicateName }
      : { ok: false, reason: 'validation', message: violation.message }
    applyDraft(
      { recordDescription: nextRecordDescription ?? draft.recordDescription, schemaNodes: nextNodes },
      message,
    )
    return { ok: true }
  }

  // Saves acknowledge → the extractable revision returns only when the visible
  // draft is exactly what persistence acknowledged; acknowledged revision
  // movement also refreshes history.
  let lastHistoryKey: string | null = null
  function reloadHistory() {
    historyAbort?.abort()
    const abort = new AbortController()
    historyAbort = abort
    persistence
      .listRevisions(historyLimit, abort.signal)
      .then((listed) => {
        if (abort.signal.aborted || disposed) return
        history = listed
        publish()
      })
      .catch(() => {
        if (abort.signal.aborted || disposed) return
        history = []
        publish()
      })
  }
  const historyKey = () =>
    `${persistence.extractionSchemaId() ?? ''}:${persistence.saveState()?.acknowledged.revisionNumber ?? ''}`
  const unsubscribeSave =
    persistence.onChange(() => {
      const save = persistence.saveState() ?? null
      if (
        pendingAdoption !== null &&
        pendingAdoption.manualSupersede &&
        save?.status === 'dirty' &&
        sameSchemaDefinition(save.acknowledged, pendingAdoption.definition)
      ) {
        // Generated/imported revision R3 committed while a concurrent manual edit to the pre-adoption
        // draft was queued behind it: explicitly clear R3's sourceCoverage on R4 so R4 never inherits
        // R3's generated coverage or suggestion attribution (Round 20 #6).
        persistence.restorePendingSourceCoverage?.({ sourceCoverage: null })
      }
      if (save?.status === 'saved' && draft !== null && pendingAdoption === null) {
        // The server owns canonicalization. Once the coordinator reports saved,
        // its acknowledgement is the authoritative visible and extractable tree.
        // While adoptGenerated owns an in-flight replacement, it checks cancellation
        // before adopting the acknowledged candidate so Stop generating never flickers
        // or installs a canceled replacement into the editor.
        if (!sameSchemaDefinition(draft, save.acknowledged)) {
          draft = normalizeSchemaDefinition(save.acknowledged)
          draftVersion += 1
        }
      }
      publish()
      const key = historyKey()
      if (key !== lastHistoryKey) {
        lastHistoryKey = key
        reloadHistory()
      }
    })
  lastHistoryKey = historyKey()
  reloadHistory()

  function flushPersistence() {
    return persistence.flush()
  }

  /** Joins a generated candidate to the revision chain — onto the acknowledged head when a schema exists (the save
   *  coordinator's expected head), else as the first revision — with the generation's declaration, which the saved
   *  revision keeps. generate() and restoreGeneration() share it. */
  async function adoptGenerated(
    definition: SchemaDefinition,
    coverage: SourceCoverage | null,
    signal?: AbortSignal,
    explicitRecordScope?: RecordScope | null,
  ): Promise<boolean> {
    if (signal?.aborted || disposed) return false
    const epoch = replacementVersion
    const draftVersionAtStart = draftVersion
    const fromClearedDraft = draft === null
    if ((persistence.extractionSchemaId() ?? null) !== null) {
      // Keep the acknowledged current draft mounted and extractable while the generated candidate joins the revision
      // chain. The save acknowledgement is the only event allowed to replace it.
      // Honor an explicit recovered record scope (e.g. Clear -> scope change -> Generate -> reload) or a local
      // pendingRecordScope chosen after Clear template; regenerating an existing template without Clear preserves its scope.
      const prevSave = persistence.saveState()
      const prevDraft = draft
      const prevPendingCoverage = persistence.pendingSourceCoverage?.() ?? null
      const requestedScope = explicitRecordScope ?? (fromClearedDraft ? pendingRecordScope : null)
      const nextScope = requestedScope !== null && requestedScope !== prevSave?.recordScope
        ? requestedScope
        : undefined
      const adoptionToken = { signal, prevPendingCoverage, definition, manualSupersede: false }
      pendingAdoption = adoptionToken
      persistence.edit(definition, coverage, nextScope)
      const adoptionGen = persistence.editGeneration?.() ?? null
      let revision: AcknowledgedSchemaRevision | null
      try {
        revision = await flushPersistence()
      } catch (error) {
        if (pendingAdoption === adoptionToken) pendingAdoption = null
        const currentSave = persistence.saveState()
        const acknowledgedGen = persistence.acknowledgedGeneration?.() ?? null
        const committedThisAdoption =
          adoptionGen !== null && acknowledgedGen !== null
            ? acknowledgedGen >= adoptionGen
            : (
                prevSave !== null &&
                currentSave !== null &&
                (
                  currentSave.acknowledged.schemaRevisionId !== prevSave.acknowledged.schemaRevisionId ||
                  currentSave.acknowledged.revisionNumber !== prevSave.acknowledged.revisionNumber
                ) &&
                sameSchemaDefinition(currentSave.acknowledged, definition)
              )
        if (committedThisAdoption) {
          // Generated/imported revision R2 already committed durably before a follow-up edit (such as
          // a concurrent Record Scope change R3) failed: adopt R2 cleanly, leave the failed follow-up
          // save in persistence for Retry, and return true so regeneration does NOT falsely report
          // "The current saved template is unchanged." (Round 18 #11). If a concurrent manual field
          // edit superseded the generated definition (Round 20 #6), clear R2's generated coverage.
          const supersededDraft = adoptionToken.manualSupersede
            && currentSave !== null
            && !sameSchemaDefinition(currentSave.draft, definition)
          if (!disposed && epoch === replacementVersion && currentSave !== null) {
            pendingRecordScope = null
            draft = normalizeSchemaDefinition(currentSave.draft)
            draftVersion += 1
            replacementVersion += 1
            sourceCoverage = supersededDraft ? null : coverage
          }
          if (signal?.aborted || disposed) return false
          return !supersededDraft
        }
        // This adoption did NOT commit (even if an earlier in-flight autosave R2 committed before our
        // queued import/regeneration R3 failed — Round 18 #6). Always clear this failed replacement's
        // staged sourceCoverage (Round 19 #8) so a concurrent manual edit can never inherit it on Retry,
        // and roll back the hidden failed replacement where appropriate.
        if (!(error instanceof SchemaRevisionConflictError) && !disposed) {
          persistence.restorePendingSourceCoverage?.(prevPendingCoverage)
        }
        if (
          !(error instanceof SchemaRevisionConflictError) &&
          !disposed &&
          epoch === replacementVersion &&
          prevSave !== null
        ) {
          const latestAck = currentSave?.acknowledged ?? prevSave.acknowledged
          const priorSaveLanded =
            currentSave !== null &&
            (
              latestAck.schemaRevisionId !== prevSave.acknowledged.schemaRevisionId ||
              latestAck.revisionNumber !== prevSave.acknowledged.revisionNumber
            )
          if (draftVersion === draftVersionAtStart) {
            if (
              prevSave.status === 'saved' ||
              (priorSaveLanded &&
                prevDraft !== null &&
                sameSchemaDefinition(prevDraft, latestAck) &&
                prevSave.recordScope === latestAck.recordScope)
            ) {
              persistence.reloadCurrent(latestAck)
              if (priorSaveLanded && (draft === null || !sameSchemaDefinition(draft, latestAck))) {
                draft = normalizeSchemaDefinition(latestAck)
                draftVersion += 1
              }
            } else if (prevDraft !== null) {
              if (persistence.restoreEdit) {
                persistence.restoreEdit(prevDraft, prevPendingCoverage, prevSave.recordScope)
              } else {
                persistence.edit(prevDraft, undefined, prevSave.recordScope)
              }
            }
          } else if (
            prevDraft !== null &&
            currentSave !== null &&
            !sameSchemaDefinition(prevDraft, currentSave.draft) &&
            sameSchemaDefinition(prevDraft, draft ?? prevDraft)
          ) {
            // Replacement itself failed (acknowledged stayed R1 or moved only to prior autosave R2)
            // while the researcher changed Record Scope during the failed save: keep their Record Scope
            // choice on prevDraft without leaving the hidden failed replacement fields inside persistence.
            if (persistence.restoreEdit) {
              persistence.restoreEdit(prevDraft, prevPendingCoverage, currentSave.recordScope)
            } else {
              persistence.edit(prevDraft, undefined, currentSave.recordScope)
            }
          }
        }
        if (signal?.aborted || disposed) return false
        throw error
      }
      const manuallySuperseded = adoptionToken.manualSupersede && (!revision || !sameSchemaDefinition(revision, definition))
      if (pendingAdoption === adoptionToken) pendingAdoption = null
      if (signal?.aborted || disposed) return false
      if (epoch !== replacementVersion) throw new Error('The template changed while saving.')
      if (!revision) throw new Error('A durable Extraction Template is required.')
      pendingRecordScope = null
      if (draft === null || !sameSchemaDefinition(draft, revision)) {
        draft = normalizeSchemaDefinition(revision)
        draftVersion += 1
      }
      replacementVersion += 1
      const revisionAdvanced =
        prevSave === null ||
        revision.schemaRevisionId !== prevSave.acknowledged.schemaRevisionId ||
        revision.revisionNumber !== prevSave.acknowledged.revisionNumber
      if (revisionAdvanced) {
        sourceCoverage = manuallySuperseded ? null : coverage
      }
      return !manuallySuperseded
    }
    if (signal?.aborted || disposed) return false
    const initialScope = explicitRecordScope ?? pendingRecordScope ?? undefined
    const revision = await persistence.initialize(definition, signal, coverage, initialScope)
    if (signal?.aborted || disposed || epoch !== replacementVersion) return false
    pendingRecordScope = null
    replacementVersion += 1
    draft = normalizeSchemaDefinition(revision)
    draftVersion += 1
    sourceCoverage = coverage
    return revision.schemaRevisionId !== null
  }

  function reloadCurrentWith(
    freshRevision?: AcknowledgedSchemaRevision,
    name?: string | null,
  ): AcknowledgedSchemaRevision | null {
    const previousRevisionId = persistence.saveState()?.acknowledged.schemaRevisionId
    const revision = persistence.reloadCurrent(freshRevision)
    if (!revision) return null
    draft = normalizeSchemaDefinition(revision)
    // Reloading the same revision retains known provenance. A competing revision has its own lineage;
    // revision responses do not carry its declaration (a reopened Project Context supplies it).
    if (revision.schemaRevisionId !== previousRevisionId) sourceCoverage = null
    if (name !== undefined) schemaName = name ?? null
    draftVersion += 1
    replacementVersion += 1
    generationError = null
    if (freshRevision !== undefined) {
      cancellationError = null
      historicalPreview = null
      previewingRevisionId = null
      pendingRecordScope = null
      input = null
    }
    publish()
    return revision
  }

  function reconcileServerState(
    incoming: (ReconcilableServerRevision & { name?: string | null }) | null,
    reconcileOptions?: { allowSchemaSwitch?: boolean },
  ): 'adopted' | 'conflict' | 'reset' | 'noop' {
    if (disposed || generating || creatingFromRevisionId !== null) return 'noop'
    const save = persistence.saveState() ?? null
    if (proposal !== null) {
      if (incoming === null) return 'noop'
      if (save) {
        if (
          incoming.extractionSchemaId !== save.acknowledged.extractionSchemaId ||
          incoming.revisionNumber < save.acknowledged.revisionNumber
        ) {
          return 'noop'
        }
        if (incoming.schemaRevisionId !== save.acknowledged.schemaRevisionId) {
          const outcome = persistence.reconcile?.(incoming, { forceConflict: true }) ?? 'noop'
          if (outcome === 'conflict') {
            publish()
            return 'conflict'
          }
        }
      }
      return 'noop'
    }
    if (incoming === null) {
      const hasExisting =
        persistence.extractionSchemaId() !== null ||
        save !== null ||
        draft !== null
      if (!hasExisting) return 'noop'
      if (save?.status === 'saving') return 'noop'
      const clean =
        input === null &&
        (persistence.extractionSchemaId() === null
          ? draft === null
          : save !== null
            ? save.status === 'saved'
            : draft === null)
      if (clean) {
        persistence.reset?.()
        draft = null
        pendingRecordScope = null
        schemaName = null
        sourceCoverage = null
        historicalPreview = null
        previewingRevisionId = null
        history = []
        lastHistoryKey = historyKey()
        draftVersion += 1
        replacementVersion += 1
        publish()
        return 'reset'
      }
      persistence.markDeletedError?.(
        new Error('The template was deleted in another tab or window.'),
      )
      publish()
      return 'conflict'
    }

    const hadSchema = persistence.extractionSchemaId() !== null
    const previousRevisionId = save?.acknowledged.schemaRevisionId ?? null
    const previousSchemaId = persistence.extractionSchemaId()
    if (!hadSchema) {
      const hasLocalDraft = draft !== null || input !== null
      const outcome =
        persistence.reconcile?.(incoming, {
          localDraft: hasLocalDraft
            ? {
                definition: draft ?? { recordDescription: '', schemaNodes: [] },
                recordScope: currentScope(),
              }
            : null,
        }) ?? 'noop'
      if (outcome === 'adopted') {
        pendingRecordScope = null
        draft = normalizeSchemaDefinition(incoming)
        if (incoming.name !== undefined) schemaName = incoming.name ?? null
        sourceCoverage = null
        generationError = null
        cancellationError = null
        draftVersion += 1
        replacementVersion += 1
        publish()
        return 'adopted'
      }
      if (outcome === 'conflict') {
        publish()
        return 'conflict'
      }
      return 'noop'
    }

    const allowSchemaSwitch =
      Boolean(reconcileOptions?.allowSchemaSwitch) &&
      input === null &&
      incoming.extractionSchemaId !== previousSchemaId
    const outcome =
      persistence.reconcile?.(incoming, { allowSchemaSwitch }) ?? 'noop'
    if (outcome === 'adopted') {
      const nextSave = persistence.saveState() ?? null
      const switchedSchema = incoming.extractionSchemaId !== previousSchemaId
      const revisionMoved =
        switchedSchema ||
        nextSave?.acknowledged.schemaRevisionId !== previousRevisionId
      if (switchedSchema) {
        pendingRecordScope = null
        draft = normalizeSchemaDefinition(incoming)
        draftVersion += 1
        historicalPreview = null
        previewingRevisionId = null
      } else if (draft !== null && nextSave?.recordScope !== null) {
        pendingRecordScope = null
      }
      if (revisionMoved) {
        replacementVersion += 1
        sourceCoverage = null
      }
      if (incoming.name !== undefined && incoming.name !== schemaName) {
        schemaName = incoming.name ?? null
      }
      publish()
      return 'adopted'
    }
    if (outcome === 'conflict') {
      publish()
      return 'conflict'
    }
    if (
      incoming.extractionSchemaId === previousSchemaId &&
      incoming.name !== undefined &&
      incoming.name !== schemaName
    ) {
      schemaName = incoming.name ?? null
      publish()
    }
    return 'noop'
  }

  let syncInFlight: Promise<'adopted' | 'conflict' | 'reset' | 'noop'> | null = null
  let syncQueued = false

  async function runSyncOnce(): Promise<'adopted' | 'conflict' | 'reset' | 'noop'> {
    if (disposed) return 'noop'
    const fetchFn = options.fetchCurrent ?? persistence.fetchCurrent
    if (!fetchFn) return 'noop'
    await persistence.waitForInFlight?.()
    if (disposed) return 'noop'
    try {
      const fetched = await fetchFn(disposeAbort.signal)
      if (disposed) return 'noop'
      const previousSchemaId = persistence.extractionSchemaId()
      const outcome = reconcileServerState(
        fetched ? { ...fetched.revision, name: fetched.name } : null,
      )
      if (outcome === 'adopted' && fetched !== null) {
        options.onServerHeadApplied?.(
          { revision: fetched.revision, name: fetched.name },
          previousSchemaId,
        )
      } else if (
        outcome === 'reset' &&
        fetched === null &&
        previousSchemaId !== null
      ) {
        options.onServerHeadApplied?.(null, previousSchemaId)
      }
      return outcome
    } catch (error) {
      if (disposed) return 'noop'
      throw error
    }
  }

  function sync(): Promise<'adopted' | 'conflict' | 'reset' | 'noop'> {
    if (disposed) return Promise.resolve('noop')
    if (syncInFlight) {
      syncQueued = true
      return syncInFlight
    }
    syncInFlight = (async () => {
      let lastOutcome: 'adopted' | 'conflict' | 'reset' | 'noop'
      try {
        do {
          syncQueued = false
          lastOutcome = await runSyncOnce()
        } while (syncQueued && !disposed)
        return lastOutcome
      } finally {
        syncInFlight = null
        syncQueued = false
      }
    })()
    return syncInFlight
  }

  async function reloadFromServer(): Promise<AcknowledgedSchemaRevision | null> {
    if (disposed) return null
    const fetchFn = options.fetchCurrent ?? persistence.fetchCurrent
    if (!fetchFn) return reloadCurrentWith()
    const fetched = await fetchFn(disposeAbort.signal)
    if (disposed) return null
    const previousSchemaId = persistence.extractionSchemaId()
    if (fetched === null) {
      reconcileServerState(null)
      if (previousSchemaId !== null) {
        options.onServerHeadApplied?.(null, previousSchemaId)
      }
      return null
    }
    const reloaded = reloadCurrentWith(fetched.revision, fetched.name)
    options.onServerHeadApplied?.(
      { revision: fetched.revision, name: fetched.name },
      previousSchemaId,
    )
    return reloaded
  }
  return {
    inputHandle() { return input ? activeHandle : null },
    beginInput(kind, value, commit) {
      writable()
      if (!draft) throw new Error('No template draft is open.')
      const id = Symbol('schema-input')
      input = { id, kind, value, error: null, stale: false }
      inputBaseVersion = draftVersion
      inputBaseScope = currentScope()
      inputEpoch = replacementVersion
      activeHandle = {
        update(value) {
          if (input?.id !== id) return
          input = { ...input, value, error: null }
          publish()
        },
        cancel() {
          if (input?.id !== id) return
          input = null; publish()
        },
        save() {
          if (input?.id !== id) return false
          try {
            if (disposed || inputIsStale() || !draft)
              throw new Error('The template changed. Copy your input, then Cancel and reopen the edit.')
            const next = commit(input.value)
            const fields = enumerateFieldPaths(next.schemaNodes)
            if (new Set(fields.map(f => f.id)).size !== fields.length) throw new Error('Field IDs must be unique.')
            const violation = newSchemaTreeViolation(draft.schemaNodes, next.schemaNodes)
            if (violation) throw new Error(violation.message)
            const previousProblems = definitionProblems(draft)
            for (const [key, message] of definitionProblems(next)) if (!previousProblems.has(key)) throw new Error(message)
            input = null
            applyDraft(next, '✎ Template updated')
            return true
          } catch (error) {
            if (input?.id === id) input = { ...input, error: error instanceof Error ? error.message : 'Invalid input.' }
            publish(); return false
          }
        },
      }
      publish()
      return activeHandle
    },
    markProposal(base) {
      const baseVersion = base?.draftVersion ?? draftVersion
      const baseRevision = base ? base.schemaRevisionId : currentExtractableRevisionId()
      const baseScope = currentScope()
      const baseEpoch = replacementVersion
      const token = Symbol('proposal')
      if (base?.workflowId) presentedOperation = { workflowId: base.workflowId, baseSchemaRevisionId: baseRevision }
      proposal = token; publish()
      function validity(): SchemaProposalValidity {
        if (proposal !== token || !draft || baseVersion !== draftVersion || baseRevision !== currentExtractableRevisionId() || baseEpoch !== replacementVersion || baseScope !== currentScope() || disposed)
          return { ok: false, reason: 'stale', message: 'Template changed during review. The proposal was discarded.' }
        const reason = input ? 'Save or Cancel the open edit first.'
          : preparing ? 'The template is being prepared; try again.'
          : committingGeneration ? 'Saving the generated template.'
          : historicalPreview || previewingRevisionId ? 'Close the historical preview first.'
          : creatingFromRevisionId ? 'A historical revision is being applied.' : null
        return reason ? { ok: false, reason: 'blocked', message: reason } : { ok: true }
      }
      return {
        validity,
        release() { if (proposal === token) { proposal = null; publish() } },
        apply(mutator, message, recordDescription) {
          const valid = validity()
          if (!valid.ok) return valid
          // Keep proposal ownership held while mutate() runs persistence.edit(), so no subscriber
          // can treat the controller as idle and switch templates before the edit is queued on this schema.
          const result = mutate(mutator, message, recordDescription)
          if (result.ok) proposal = null
          publish()
          return result
        },
      }
    },
    async prepareUse() {
      const reason = blocked() ?? (generating ? 'Wait for template generation.' : null)
      if (reason) throw new Error(reason)
      const epoch = replacementVersion
      preparing = true; publish()
      try {
        const revision = await flushPersistence()
        const save = persistence.saveState()
        if (disposed || proposal || input || historicalPreview || previewingRevisionId || epoch !== replacementVersion || !revision || !draft || !sameSchemaDefinition(draft, revision) || save?.status !== 'saved' || save.recordScope !== revision.recordScope)
          throw new Error('The current template could not be prepared. Save or retry before running.')
        return Object.freeze({ extractionSchemaId: revision.extractionSchemaId, schemaRevisionId: revision.schemaRevisionId, recordScope: revision.recordScope })
      } finally { preparing = false; publish() }
    },
    snapshot() {
      return snapshot
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },

    async generate(request, options = {}) {
      if (disposed || committingGeneration) return
      writable()
      const base = draft ? structuredClone(draft) : null
      const baseRevisionId = persistence.saveState()?.acknowledged.schemaRevisionId ?? null
      const baseScope = currentScope()
      const epoch = replacementVersion
      generationAbort?.abort()
      const abort = new AbortController()
      generationAbort = abort
      generationCancel = options.cancel ?? null
      const settle = () => {
        if (generationAbort === abort) {
          committingGeneration = false
          generationCancel = null
        }
      }
      generating = true
      committingGeneration = false
      generationError = null
      cancellationError = null
      historicalPreview = null
      publish()
      try {
        let declared: SourceCoverage | null = null
        let notes: readonly FieldNote[] = []
        const generatedSchema = await request(abort.signal, (coverage) => {
          declared = coverage
        }, (declaredNotes) => {
          notes = declaredNotes
        })
        if (abort.signal.aborted || disposed) return
        if (input || proposal || baseScope !== currentScope() || epoch !== replacementVersion || (base === null ? draft !== null : !draft || !sameSchemaDefinition(base, draft))) throw new Error('The template changed during generation. Generate again from the current template.')
        const { definition, rewrites } = generatedDefinition(generatedSchema, notes, base)
        if (abort.signal.aborted || disposed) return
        // Generation has finished and is entering durable commit: disable Stop so neither an orphaned
        // first template nor a spurious re-appended revision invalidating an approved template can occur.
        committingGeneration = true
        generationCancel = null
        publish()
        const adopted = await adoptGenerated(definition, declared, abort.signal)
        if (generationAbort === abort) committingGeneration = false
        if (abort.signal.aborted || disposed || !adopted) {
          if (generationAbort === abort && !disposed) {
            generating = false
            publish()
          }
          return
        }
        generatedVersion = replacementVersion
        if (options.workflowId) presentedOperation = { workflowId: options.workflowId, baseSchemaRevisionId: baseRevisionId }
        offerRewrites(rewrites, baseRevisionId, options.discardRewrites, options.workflowId)
        generating = false
        publish()
      } catch (error) {
        if (generationAbort === abort) committingGeneration = false
        if (abort.signal.aborted || disposed) return
        generating = false
        generationError =
          error instanceof Error ? error.message : 'Template generation failed.'
        publish()
      } finally {
        settle()
      }
    },
    operationScope() {
      return { projectContextId: persistence.projectContextId(), extractionSchemaId: persistence.extractionSchemaId() }
    },
    /** Saves a generation that finished while no tab waited for it (a reload or a restart), but only onto its base: the
     *  base is still the acknowledged revision of a clean draft, or no Extraction Schema exists yet. Anything else — and a
     *  conflict, meaning newer work landed first — drops it without an error (spec, *Generation*). */
    async restoreGeneration(template, baseSchemaRevisionId, coverage = null, fieldDescriptions = [], recordScope = null, discardRewrites, workflowId) {
      if (disposed || generating || restoringGeneration || blocked()) return false
      const save = persistence.saveState() ?? null
      const onBase = baseSchemaRevisionId === null
        ? (persistence.extractionSchemaId() ?? null) === null && draft === null
        : save?.status === 'saved' && save.acknowledged.schemaRevisionId === baseSchemaRevisionId
          && currentExtractableRevisionId() === baseSchemaRevisionId
      if (!onBase) return false
      let candidate: ReturnType<typeof generatedDefinition>
      try {
        candidate = generatedDefinition(template, fieldDescriptions, save?.acknowledged ?? null)
      } catch {
        return false
      }
      // Keep the Record Scope the recovered generation was made for, both on a first generation
      // and after Clear + scope change + Generate + reload onto an existing base revision.
      if (baseSchemaRevisionId === null && pendingRecordScope === null && recordScope) pendingRecordScope = recordScope
      const versionBeforeSave = draftVersion
      restoringGeneration = true
      try {
        publish()
        const saved = await adoptGenerated(candidate.definition, coverage, undefined, recordScope)
        if (saved) {
          generatedVersion = replacementVersion
          offerRewrites(candidate.rewrites, baseSchemaRevisionId, discardRewrites, workflowId)
        }
        return saved
      } catch (error) {
        if (disposed) return false
        // Drop a stale generation silently only while the editor is untouched.
        // A concurrent edit belongs to the researcher and needs the ordinary conflict UI.
        if (error instanceof SchemaRevisionConflictError && draftVersion === versionBeforeSave && !input) {
          const current = persistence.reloadCurrent() ?? null
          if (current) {
            draft = normalizeSchemaDefinition(current)
            draftVersion += 1
            replacementVersion += 1
            sourceCoverage = null
          }
        }
        return false
      } finally {
        restoringGeneration = false
        if (!disposed) publish()
      }
    },
    resolveNoteRewrite(rewrite, action) {
      if (blocked() || generating || persistence.saveState()?.status === 'conflict') return
      pruneRewrites()
      if (!noteRewrites.includes(rewrite)) return
      if (action === 'discard') {
        noteRewrites = noteRewrites.filter(item => item !== rewrite)
        const discard = pendingDiscard
        if (noteRewrites.length) discard?.decisions?.keep(rewrite.id)
        if (!noteRewrites.length && discard && discard.base === currentExtractableRevisionId()
          && persistence.saveState()?.status === 'saved') {
          pendingDiscard = null
          const epoch = replacementVersion
          void discard.remove(discard.base).then(() => discard.decisions?.clear()).catch(() => {
            if (disposed || epoch !== replacementVersion || discard.base !== currentExtractableRevisionId()) return
            cancellationError = 'Your original note is still in use. The suggestion could not be dismissed and may return after a reload.'
            publish()
          })
        }
        publish()
        return
      }
      // An accepted rewrite is an explicit researcher decision. Save it like a manual edit.
      mutate(nodes => {
        const updated = structuredClone(nodes)
        const field = enumerateFieldPaths(updated).find(item => item.id === rewrite.id)!
        field.node.description = rewrite.proposed
        return updated
      }, 'Field note updated.')
    },
    cancelGeneration() {
      // Once model generation has finished and the revision is committing to persistence, Stop is disabled
      // so neither an orphaned first template nor a spurious re-appended revision can be created.
      if (committingGeneration) return
      // A user's Stop: tell Studio, then stop waiting. dispose() only stops waiting — the workflow runs on and a
      // reloaded page finds it (spec, *A client abort only detaches*).
      const cancel = generationCancel
      generationCancel = null
      cancellationError = null
      // Stop waiting either way; a cancel Studio did not confirm is said, since the workflow may run on and the
      // reloaded panel will show it as an earlier request with its own Stop.
      void cancel?.().catch(() => {
        if (disposed) return
        cancellationError = 'The generation could not be stopped on the server; it may still be running and will show as an earlier request after a reload.'
        publish()
      })
      generationAbort?.abort()
      if (!generating) return
      generating = false
      publish()
    },

    async confirmDefinition(definition) {
      writable()
      const baseNodes = draft?.schemaNodes ?? persistence.saveState()?.acknowledged.schemaNodes ?? null
      const preserved = baseNodes
        ? { ...definition, schemaNodes: preserveNodeIdsFromBase(definition.schemaNodes, baseNodes) }
        : definition
      if (await adoptGenerated(preserved, null)) generatedVersion = replacementVersion
      publish()
    },
    commit(mutator, message) {
      if (blocked()) return { ok: false, reason: 'no-draft' }
      return mutate(mutator, message)
    },
    replaceDraft(definition, message) {
      writable()
      replacementVersion += 1
      // Recovery changes edit authority, while the edits still derive from the saved source declaration.
      applyDraft(normalizeSchemaDefinition(definition), message)
    },
    clearDraft(message) {
      if (blocked()) return { ok: false, reason: 'no-draft' }
      if (!draft) return { ok: false, reason: 'no-draft' }
      replacementVersion += 1
      applyDraft(
        { recordDescription: draft.recordDescription, schemaNodes: [] },
        message,
      )
      return { ok: true }
    },
    setRecordScope(recordScope) {
      writable()
      const save = persistence.saveState() ?? null
      if (!save || draft === null) {
        // No revision yet, or the draft was cleared: hold the choice locally until a generated template lands.
        if (recordScope === pendingRecordScope) return
        pendingRecordScope = recordScope
        draftVersion += 1
        publish()
        return
      }
      pendingRecordScope = null
      if (recordScope === save.recordScope) return
      // The acknowledged revision runs the other scope: it is no longer what a run would use until the save lands.
      historicalPreview = null
      draftVersion += 1
      persistence.setRecordScope(recordScope)
      publish()
      options.onCommitMessage?.(`✎ Changed to ${RECORD_SCOPE_WORDS[recordScope].long.toLowerCase()}`)
    },

    listOlderRevisions(beforeRevisionNumber, signal) {
      return persistence.listRevisions(historyLimit, signal, beforeRevisionNumber)
    },
    async previewHistoricalRevision(schemaRevisionId) {
      if (input || preparing || proposal || creatingFromRevisionId || disposed) throw new Error(blocked() ?? 'Editor busy.')
      const request = ++previewRequest
      const epoch = replacementVersion
      previewingRevisionId = schemaRevisionId
      publish()
      try {
        const loaded = await persistence.getRevision(schemaRevisionId)
        if (request !== previewRequest || epoch !== replacementVersion || disposed) return loaded
        historicalPreview = loaded
        return historicalPreview
      } finally {
        if (request === previewRequest) previewingRevisionId = null
        if (!disposed) publish()
      }
    },
    closeHistoricalPreview() {
      previewRequest += 1
      previewingRevisionId = null
      if (historicalPreview === null) { publish(); return }
      historicalPreview = null
      publish()
    },
    async createCurrentRevisionFromHistory(schemaRevisionId) {
      if (input || preparing || proposal || disposed) throw new Error(blocked() ?? 'Editor busy.')
      if (creatingFromRevisionId !== null)
        throw new Error('A historical revision is already being applied.')
      const epoch = replacementVersion
      creatingFromRevisionId = schemaRevisionId
      publish()
      try {
        const loaded =
          historicalPreview?.schemaRevisionId === schemaRevisionId
            ? historicalPreview
            : await persistence.getRevision(schemaRevisionId)
        await flushPersistence()
        if (disposed || epoch !== replacementVersion) throw new Error('The template changed while loading history.')
        draft = normalizeSchemaDefinition(loaded)
        draftVersion += 1
        replacementVersion += 1
        historicalPreview = null
        // Restored content is not the current suggestion's: the new revision records no declaration.
        sourceCoverage = null
        persistence.edit(draft, null)
        publish()
        const savingEpoch = replacementVersion
        const created = await flushPersistence()
        if (disposed || savingEpoch !== replacementVersion) throw new Error('The template changed while saving history.')
        if (!created)
          throw new Error('A durable Extraction Template is required.')
        if (draft === null || !sameSchemaDefinition(draft, created)) {
          draft = normalizeSchemaDefinition(created)
          draftVersion += 1
        }
        replacementVersion += 1
        historicalPreview = null
        options.onCommitMessage?.(
          `Created from Template Revision ${loaded.revisionNumber}`,
        )
        publish()
        return created
      } finally {
        creatingFromRevisionId = null
        if (!disposed) publish()
      }
    },

    ...(options.readRevision ? { readRevision: options.readRevision } : {}),

    async requestModelEdit() {
      const revision = await this.prepareUse()
      return persistence.modelContext(revision)
    },
    reloadCurrent() {
      return reloadCurrentWith()
    },
    reconcileServerState,
    waitForInFlight() {
      return persistence.waitForInFlight?.() ?? null
    },
    sync,
    reloadFromServer,
    flush() {
      return flushPersistence()
    },

    async reset() {
      writable()
      const epoch = replacementVersion
      preparing = true
      publish()
      try {
        await flushPersistence()
        if (disposed || epoch !== replacementVersion) throw new Error('The template changed while clearing.')
        generationAbort?.abort()
        generating = false
        generationError = null
        pendingRecordScope = persistence.saveState()?.recordScope ?? pendingRecordScope
        draft = null
        sourceCoverage = null
        draftVersion += 1
        replacementVersion += 1
        historicalPreview = null
      } finally {
        preparing = false
        publish()
      }
    },

    dispose() {
      disposed = true
      disposeAbort.abort()
      unsubscribeSave()
      historyAbort?.abort()
      generationAbort?.abort()
      persistence.dispose()
      listeners.clear()
    },
  }
}
