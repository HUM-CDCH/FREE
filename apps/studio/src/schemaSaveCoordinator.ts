import type { RecordScope, SchemaDefinition } from 'extraction/schema'
import type { SchemaRevision } from '../shared/schemaRevision.contract'
import { sameSchemaDefinition } from './schemaDefinitionEquality'
import { SchemaRevisionConflictError } from './schemaRevisions'

export type AcknowledgedSchemaRevision = Pick<
  SchemaRevision,
  | 'schemaRevisionId'
  | 'extractionSchemaId'
  | 'revisionNumber'
  | 'recordDescription'
  | 'recordScope'
  | 'schemaNodes'
> & {
  stabilisedAt?: string | null
}

export type ReconcilableServerRevision = AcknowledgedSchemaRevision & {
  stabilisedAt?: string | null
}

export type SchemaSaveState = {
  status: 'saved' | 'dirty' | 'saving' | 'conflict' | 'error'
  acknowledged: AcknowledgedSchemaRevision
  draft: SchemaDefinition
  /**
   * The record scope the draft is saved with: the acknowledged revision's until the researcher chooses another. It is
   * kept beside the definition, never in it, so an edit's append omits it and inherits its head's.
   */
  recordScope: RecordScope | null
  currentRevision?: SchemaRevision
  error?: Error
}

/** `recordScope` is given only for a scope change; omitted, the new revision inherits its head's. */
type Save = (
  expectedRevisionNumber: number,
  definition: SchemaDefinition,
  recordScope?: RecordScope,
) => Promise<SchemaRevision>

const definitionOf = (
  revision: AcknowledgedSchemaRevision,
): SchemaDefinition => ({
  recordDescription: revision.recordDescription,
  schemaNodes: revision.schemaNodes,
})

/** Whether the draft and its scope are exactly what `acknowledged` saved. */
const savedAs = (
  acknowledged: AcknowledgedSchemaRevision,
  draft: SchemaDefinition,
  recordScope: RecordScope | null,
) =>
  recordScope === acknowledged.recordScope &&
  sameSchemaDefinition(draft, definitionOf(acknowledged))

export function createSchemaSaveCoordinator(
  initial: AcknowledgedSchemaRevision,
  save: Save,
  debounceMs = 1500,
  onChange: (state: SchemaSaveState) => void = () => undefined,
) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let inFlight = false
  let inFlightPromise: Promise<void> | null = null
  let editGen = 0
  let acknowledgedGen = 0
  let state: SchemaSaveState = {
    status: 'saved',
    acknowledged: initial,
    draft: definitionOf(initial),
    recordScope: initial.recordScope,
  }
  let waiters: Array<{
    resolve: (revision: AcknowledgedSchemaRevision) => void
    reject: (error: Error) => void
  }> = []

  const publish = (next: SchemaSaveState) => {
    state = next
    onChange(state)
  }
  const settle = (error?: Error) => {
    const pending = waiters
    waiters = []
    for (const waiter of pending)
      if (error) waiter.reject(error)
      else waiter.resolve(state.acknowledged)
  }
  const clearScheduled = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
  const start = (): Promise<void> | null => {
    clearScheduled()
    if (inFlightPromise) return inFlightPromise
    if (savedAs(state.acknowledged, state.draft, state.recordScope)) {
      publish({ ...state, status: 'saved' })
      settle()
      return null
    }
    inFlight = true
    const run = (async () => {
      try {
        while (true) {
          clearScheduled()
          if (savedAs(state.acknowledged, state.draft, state.recordScope)) {
            publish({ ...state, status: 'saved' })
            settle()
            return
          }
          const submitted = state.draft
          const submittedScope = state.recordScope
          const submittedGen = editGen
          const expected = state.acknowledged.revisionNumber
          // Only a scope change names one; every other save inherits its head's.
          const scopeChange =
            submittedScope !== null && submittedScope !== state.acknowledged.recordScope
              ? submittedScope
              : undefined
          publish({ ...state, status: 'saving', error: undefined })
          try {
            const acknowledged = scopeChange
              ? await save(expected, submitted, scopeChange)
              : await save(expected, submitted)
            acknowledgedGen = submittedGen
            if (sameSchemaDefinition(state.draft, submitted) && state.recordScope === submittedScope) {
              publish({
                status: 'saved',
                acknowledged,
                draft: definitionOf(acknowledged),
                recordScope: acknowledged.recordScope,
              })
              settle()
              return
            }
            publish({ ...state, status: 'dirty', acknowledged })
          } catch (error) {
            if (error instanceof SchemaRevisionConflictError) {
              publish({
                ...state,
                status: 'conflict',
                currentRevision: error.currentRevision,
              })
              settle(error)
            } else {
              const failure =
                error instanceof Error ? error : new Error('Template save failed.')
              publish({ ...state, status: 'error', error: failure })
              settle(failure)
            }
            return
          }
        }
      } finally {
        inFlight = false
        inFlightPromise = null
      }
    })()
    inFlightPromise = run
    return run
  }
  const schedule = () => {
    clearScheduled()
    if (debounceMs === 0) void start()
    else timer = setTimeout(() => void start(), debounceMs)
  }
  const disposeWithPromise = (): Promise<void> | null => {
    const pending = timer !== undefined || state.status === 'error'
    clearScheduled()
    if (pending) return start()
    return inFlightPromise
  }

  return {
    get state() {
      return state
    },
    edit(definition: SchemaDefinition, recordScope?: RecordScope | null) {
      editGen += 1
      if (state.status === 'conflict')
        publish({ ...state, draft: definition, ...(recordScope !== undefined ? { recordScope } : {}) })
      else {
        publish({
          ...state,
          status: inFlight ? 'saving' : 'dirty',
          draft: definition,
          ...(recordScope !== undefined ? { recordScope } : {}),
        })
        schedule()
      }
    },
    /**
     * A scope change is a schema change with the same conflict check and flush as an edit, but a discrete choice: it
     * saves at once instead of waiting out the debounce. The save carries the latest draft too, so a pending edit lands
     * in the same revision; while another save is in flight, that save's acknowledgement re-saves with this scope.
     */
    setRecordScope(recordScope: RecordScope) {
      editGen += 1
      if (state.status === 'conflict') publish({ ...state, recordScope })
      else {
        publish({
          ...state,
          status: inFlight ? 'saving' : 'dirty',
          recordScope,
        })
        void start()
      }
    },
    /** Saves now and resolves with the acknowledged revision. A failed save is retried: flush is the Retry. */
    flush(): Promise<AcknowledgedSchemaRevision> {
      if (state.status === 'conflict')
        return Promise.reject(
          new SchemaRevisionConflictError(state.currentRevision!),
        )
      if (!inFlight && savedAs(state.acknowledged, state.draft, state.recordScope)) {
        publish({ ...state, status: 'saved' })
        return Promise.resolve(state.acknowledged)
      }
      clearScheduled()
      const promise = new Promise<AcknowledgedSchemaRevision>(
        (resolve, reject) => {
          waiters.push({ resolve, reject })
        },
      )
      void start()
      return promise
    },
    reloadCurrent(freshRevision?: AcknowledgedSchemaRevision): AcknowledgedSchemaRevision {
      clearScheduled()
      acknowledgedGen = editGen
      const acknowledged =
        freshRevision ??
        (state.status === 'conflict' && state.currentRevision
          ? state.currentRevision
          : state.acknowledged)
      publish({
        status: 'saved',
        acknowledged,
        draft: definitionOf(acknowledged),
        recordScope: acknowledged.recordScope,
      })
      return acknowledged
    },
    reconcile(
      serverRevision: ReconcilableServerRevision,
      options?: { forceConflict?: boolean },
    ): 'adopted' | 'conflict' | 'noop' {
      if (
        serverRevision.extractionSchemaId !== state.acknowledged.extractionSchemaId ||
        serverRevision.revisionNumber < state.acknowledged.revisionNumber
      ) {
        return 'noop'
      }
      const revisionChanged =
        serverRevision.schemaRevisionId !== state.acknowledged.schemaRevisionId
      const incomingStabilised = revisionChanged
        ? serverRevision.stabilisedAt
        : serverRevision.stabilisedAt === undefined
          ? state.acknowledged.stabilisedAt
          : serverRevision.stabilisedAt
      const nextAcknowledged: AcknowledgedSchemaRevision =
        incomingStabilised === undefined
          ? serverRevision
          : { ...serverRevision, stabilisedAt: incomingStabilised }
      const stabilisedChanged =
        serverRevision.stabilisedAt !== undefined &&
        incomingStabilised !== (state.acknowledged.stabilisedAt ?? null)

      if (
        state.status === 'conflict' &&
        state.currentRevision?.schemaRevisionId === serverRevision.schemaRevisionId &&
        (serverRevision.stabilisedAt === undefined ||
          (state.currentRevision.stabilisedAt ?? null) === serverRevision.stabilisedAt)
      ) {
        return 'noop'
      }

      if (!revisionChanged && !stabilisedChanged) {
        return 'noop'
      }

      if (
        !options?.forceConflict &&
        !inFlight &&
        timer === undefined &&
        savedAs(state.acknowledged, state.draft, state.recordScope) &&
        state.status !== 'conflict' &&
        state.status !== 'error'
      ) {
        publish({
          status: 'saved',
          acknowledged: nextAcknowledged,
          draft: definitionOf(nextAcknowledged),
          recordScope: nextAcknowledged.recordScope,
        })
        return 'adopted'
      }

      if (revisionChanged) {
        if (inFlight) {
          return 'noop'
        }
        clearScheduled()
        publish({
          ...state,
          status: 'conflict',
          currentRevision: serverRevision as SchemaRevision,
          error: new SchemaRevisionConflictError(serverRevision as SchemaRevision),
        })
        return 'conflict'
      }

      publish({
        ...state,
        acknowledged: nextAcknowledged,
      })
      return 'adopted'
    },
    editGeneration(): number {
      return editGen
    },
    acknowledgedGeneration(): number {
      return acknowledgedGen
    },
    waitForInFlight(): Promise<void> | null {
      return inFlightPromise
    },
    disposeWithPromise,
    /**
     * Stops the debounce. A save it was holding, or a failed one, starts now rather than being dropped (an in-app
     * navigation away keeps the page alive for it); nothing waits for it, and a later failure has no one left to show it to.
     */
    dispose() {
      void disposeWithPromise()
    },
  }
}

export type SchemaSaveCoordinator = ReturnType<
  typeof createSchemaSaveCoordinator
>
