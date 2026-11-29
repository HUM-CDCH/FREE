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
>

type SchemaDraft = {
  acknowledged: AcknowledgedSchemaRevision
  draft: SchemaDefinition
  /**
   * The record scope the draft is saved with: the acknowledged revision's until the researcher chooses another. It is
   * kept beside the definition, never in it, so an edit's append omits it and inherits its head's.
   */
  recordScope: RecordScope | null
}

export type SchemaSaveState = SchemaDraft & (
  | { status: 'saved' | 'dirty' | 'saving'; currentRevision?: never; error?: never }
  | { status: 'conflict'; currentRevision: SchemaRevision; error?: never }
  | { status: 'error'; currentRevision?: never; error: Error }
)

type SavePhase = SchemaSaveState & (
  | { status: 'saved' | 'conflict' | 'error' }
  | { status: 'dirty'; timer?: ReturnType<typeof setTimeout> }
  | { status: 'saving'; submission: { definition: SchemaDefinition; scope: RecordScope | null } }
)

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
  let state: SavePhase = saved(initial)
  function saved(acknowledged: AcknowledgedSchemaRevision): SavePhase {
    return { status: 'saved', acknowledged, draft: definitionOf(acknowledged), recordScope: acknowledged.recordScope }
  }
  let waiters: Array<{
    resolve: (revision: AcknowledgedSchemaRevision) => void
    reject: (error: Error) => void
  }> = []

  const publish = (next: SavePhase) => {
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
  function clearScheduled() {
    if (state.status === 'dirty') clearTimeout(state.timer)
  }

  async function start(): Promise<void> {
    if (state.status === 'saving' || state.status === 'conflict') return
    clearScheduled()
    const { acknowledged, draft, recordScope } = state
    if (savedAs(acknowledged, draft, recordScope)) {
      publish(saved(acknowledged))
      settle()
      return
    }
    const submission = { definition: draft, scope: recordScope }
    const scopeChange = recordScope !== null && recordScope !== acknowledged.recordScope ? recordScope : undefined
    publish({ status: 'saving', acknowledged, draft, recordScope, submission })
    try {
      const revision = scopeChange
        ? await save(acknowledged.revisionNumber, draft, scopeChange)
        : await save(acknowledged.revisionNumber, draft)
      if (!revision) throw new Error('The server did not acknowledge the template save.')
      acknowledge(submission, revision)
    } catch (error) {
      const latest = { acknowledged, draft: state.draft, recordScope: state.recordScope }
      if (error instanceof SchemaRevisionConflictError) {
        publish({ ...latest, status: 'conflict', currentRevision: error.currentRevision })
        settle(error)
      } else {
        const failure = error instanceof Error ? error : new Error('Template save failed.')
        publish({ ...latest, status: 'error', error: failure })
        settle(failure)
      }
    }
  }

  function acknowledge(submission: { definition: SchemaDefinition; scope: RecordScope | null }, revision: SchemaRevision) {
    const latest = state
    if (latest.status !== 'saving' || latest.submission !== submission) return
    if (sameSchemaDefinition(latest.draft, submission.definition) && latest.recordScope === submission.scope) {
      publish(saved(revision))
      settle()
    } else {
      publish({ status: 'dirty', acknowledged: revision, draft: latest.draft, recordScope: latest.recordScope })
      void start()
    }
  }

  function change(update: Partial<Pick<SchemaDraft, 'draft' | 'recordScope'>>, delay: number) {
    if (state.status === 'saving' || state.status === 'conflict') {
      publish({ ...state, ...update })
      return
    }
    clearScheduled()
    const { acknowledged, draft, recordScope } = state
    const timer = delay === 0 ? undefined : setTimeout(() => void start(), delay)
    publish({ status: 'dirty', acknowledged, draft, recordScope, ...update, timer })
    if (delay === 0) void start()
  }

  return {
    get state(): SchemaSaveState {
      return state
    },
    edit(definition: SchemaDefinition) {
      change({ draft: definition }, debounceMs)
    },
    /**
     * A scope change is a schema change with the same conflict check and flush as an edit, but a discrete choice: it
     * saves at once instead of waiting out the debounce. The save carries the latest draft too, so a pending edit lands
     * in the same revision; while another save is in flight, that save's acknowledgement re-saves with this scope.
     */
    setRecordScope(recordScope: RecordScope) {
      change({ recordScope }, 0)
    },
    /** Saves now and resolves with the acknowledged revision. A failed save is retried: flush is the Retry. */
    flush(): Promise<AcknowledgedSchemaRevision> {
      if (state.status === 'conflict') return Promise.reject(new SchemaRevisionConflictError(state.currentRevision))
      const promise = new Promise<AcknowledgedSchemaRevision>((resolve, reject) => {
        waiters.push({ resolve, reject })
      })
      void start()
      return promise
    },
    reloadCurrent(): AcknowledgedSchemaRevision {
      if (state.status === 'saving') return state.acknowledged
      clearScheduled()
      const acknowledged = state.status === 'conflict' ? state.currentRevision : state.acknowledged
      publish(saved(acknowledged))
      return acknowledged
    },
    /**
     * Stops the debounce. A save it was holding, or a failed one, starts now rather than being dropped (an in-app
     * navigation away keeps the page alive for it); nothing waits for it, and a later failure has no one left to show it to.
     */
    dispose() {
      if (state.status === 'dirty' || state.status === 'error') void start()
    },
  }
}

export type SchemaSaveCoordinator = ReturnType<
  typeof createSchemaSaveCoordinator
>
