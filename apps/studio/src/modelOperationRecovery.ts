import type { ProposedSchemaEdit } from '../shared/schemaEdit.contract'
import { MODEL_OPERATION_PAGE_SIZE, type ModelOperation } from '../shared/modelOperation.contract'
import type { SchemaEditorSnapshot } from './currentSchemaRevision'

type Admission = Pick<ModelOperation, 'workflowId' | 'baseSchemaRevisionId'>

/** Remember only choices offered during this template visit, across PDF changes and failed Clears. */
export function createRecoveryChoices() {
  const superseded = new Set<string>()
  const incomplete = new Map<string | null, { workflowId: string; newer: Set<string> }>()
  let order: Admission[] = []

  function compare() {
    // The listing is newest first. Only the server's admission order is reliable across clock changes.
    for (const [base, { workflowId, newer }] of incomplete) {
      const index = order.findIndex(item => item.workflowId === workflowId)
      if (index >= 0) {
        for (const earlier of order.slice(index + 1)) {
          if (earlier.baseSchemaRevisionId === base) superseded.add(earlier.workflowId)
        }
        // Once all earlier IDs are known, new requests can appear freely on this base.
        if (order.length < MODEL_OPERATION_PAGE_SIZE) incomplete.delete(base)
      }
      // A discarded choice may have fallen off the page. A row ahead of a known newer
      // request is newer too. Defer the others without treating them as choices.
      const boundary = index >= 0 ? index : order.findLastIndex(item => newer.has(item.workflowId))
      if (boundary > 0) for (const item of order.slice(0, boundary)) newer.add(item.workflowId)
    }
  }

  return {
    observe(listed: readonly Admission[]) {
      order = listed.map(({ workflowId, baseSchemaRevisionId }) => ({ workflowId, baseSchemaRevisionId }))
      compare()
    },
    rememberChoice({ workflowId, baseSchemaRevisionId }: Admission) {
      if (superseded.has(workflowId)) return
      superseded.add(workflowId)
      incomplete.set(baseSchemaRevisionId, { workflowId, newer: new Set() })
      compare()
    },
    canRestore({ workflowId, baseSchemaRevisionId }: Admission) {
      const choice = incomplete.get(baseSchemaRevisionId)
      return !superseded.has(workflowId) && (!choice || choice.newer.has(workflowId))
    },
  }
}

export type RecoveryView = Readonly<{
  /** The acknowledged revision when the draft is clean on it; null while dirty, unsaved, recovered or local. */
  cleanCurrentRevisionId: string | null
  noSchemaYet: boolean
  busy: boolean
}>
export type RecoveryPlan = Readonly<{
  running: readonly ModelOperation[]
  saveGeneration: Extract<ModelOperation, { kind: 'generation' }> | null
  reopenProposal: Extract<ModelOperation, { kind: 'proposal' }> | null
  /** Workflow IDs that failed with model_key_required: the page resends its keys once for them. */
  keyMissing: readonly string[]
}>

export function recoveryView(snapshot: SchemaEditorSnapshot, busy: boolean): RecoveryView {
  const save = snapshot.save
  // Clean: saved, and the visible draft is exactly the acknowledged revision.
  const clean = save?.status === 'saved' && snapshot.extractableSchemaRevisionId === save.acknowledged.schemaRevisionId
  return {
    cleanCurrentRevisionId: clean ? save.acknowledged.schemaRevisionId : null,
    noSchemaYet: snapshot.extractionSchemaId === null && snapshot.draft === null,
    busy: busy || snapshot.generating || !!snapshot.restoringGeneration || snapshot.historicalPreview !== null || Boolean(snapshot.useBlockedReason),
  }
}

const live = (operation: ModelOperation) => operation.status === 'QUEUED' || operation.status === 'RUNNING'

/**
 * What a page does with the operations it found on load (spec, *What the schema panel does on load*). Running ones are
 * shown and polled. Of the finished ones, only the newest whose base is still the current revision acts — a generation
 * is saved, a proposal reopened, never both, since saving moves the base — and only while nothing else is under way. A
 * generation without a base acts only while no Extraction Schema exists; a proposal only onto a clean draft. Everything
 * else is dropped, as a reload drops a conflicted save today.
 */
export function planRecovery(
  operations: readonly ModelOperation[],
  view: RecoveryView,
  reviewable: (response: ProposedSchemaEdit) => boolean = () => true,
): RecoveryPlan {
  const onBase = (operation: ModelOperation) =>
    operation.baseSchemaRevisionId === null ? view.noSchemaYet : operation.baseSchemaRevisionId === view.cleanCurrentRevisionId
  const actionable = (operation: ModelOperation) =>
    operation.status === 'SUCCEEDED' && onBase(operation)
    && (operation.kind === 'generation'
      ? operation.template !== null
      : operation.response?.status === 'proposed' && reviewable(operation.response))
  const newest = view.busy ? undefined : operations.find(actionable)
  return {
    running: operations.filter(live),
    saveGeneration: newest?.kind === 'generation' ? newest : null,
    reopenProposal: newest?.kind === 'proposal' ? newest : null,
    keyMissing: operations.filter((operation) => operation.failure?.code === 'model_key_required').map((operation) => operation.workflowId),
  }
}
