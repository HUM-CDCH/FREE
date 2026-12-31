import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { SchemaNode } from 'extraction/schema'
import { deleteModelOperation } from './api'
import type { SchemaEditorController } from './currentSchemaRevision'
import {
  replaySchemaChanges,
  toggleAcceptedSchemaChange,
  type DerivedProposal,
} from '../shared/schemaChanges'

export type PendingSchemaProposal = DerivedProposal & {
  original: SchemaNode[]
  /** The proposal's `edit:` workflow, when Studio recorded one: Discard deletes it so a reload cannot reopen it. */
  workflowId: string | null
  ownership: ReturnType<SchemaEditorController['markProposal']>
}

export type SchemaProposalReview = {
  readonly pending: PendingSchemaProposal | null
  readonly acceptedChangeIds: ReadonlySet<string>
  readonly acceptedRecordDescription?: boolean
  readonly replay: ReturnType<typeof replaySchemaChanges> | null
  readonly canApply: boolean
  start(
    proposal: DerivedProposal,
    original: SchemaNode[],
    originalDraftVersion: number,
    originalSchemaRevisionId: string | null,
    workflowId: string | null,
  ): void
  toggle(changeId: string): void
  toggleRecordDescription?(): void
  /** True when the proposal was applied; false when it was refused (kept for review) or discarded as stale. */
  apply(): boolean
  discard(): void
  reset(): void
}

/** Owns proposal acceptance, invariant-safe replay, apply, discard, and reset. */
export function useSchemaProposalReview(
  schema: SchemaEditorController,
  appendMessage: (message: string) => void,
  removeOperation = deleteModelOperation,
): SchemaProposalReview {
  useSyncExternalStore(schema.subscribe, schema.snapshot)
  const marker = useRef<ReturnType<SchemaEditorController['markProposal']> | null>(null)
  useEffect(() => () => marker.current?.release(), [schema])
  // A proposal can stay open when another PDF is selected. Its local operation
  // still belongs to the source that produced it.
  const [pending, setPending] = useState<(PendingSchemaProposal & { remove: typeof deleteModelOperation }) | null>(null)
  const [acceptedChangeIds, setAcceptedChangeIds] = useState<Set<string>>(
    new Set(),
  )
  const [acceptedRecordDescription, setAcceptedRecordDescription] = useState(false)
  const replay = useMemo(
    () =>
      pending
        ? replaySchemaChanges(
            pending.original,
            pending.changes,
            acceptedChangeIds,
          )
        : null,
    [acceptedChangeIds, pending],
  )
  const applyRecordDescription = Boolean(pending?.recordDescription && acceptedRecordDescription)
  const hasAnyChanges = Boolean(replay?.hasChanges || applyRecordDescription)
  const totalAppliedCount = (replay?.appliedCount ?? 0) + (applyRecordDescription ? 1 : 0)

  const reset = useCallback(() => {
    if (!pending || marker.current !== pending.ownership) return
    pending.ownership.release()
    marker.current = null
    setPending(null)
    setAcceptedChangeIds(new Set())
    setAcceptedRecordDescription(false)
  }, [pending])

  const start = useCallback(
    (
      proposal: DerivedProposal,
      original: SchemaNode[],
      originalDraftVersion: number,
      originalSchemaRevisionId: string | null,
      workflowId: string | null,
    ) => {
      marker.current?.release()
      marker.current = schema.markProposal({ draftVersion: originalDraftVersion, schemaRevisionId: originalSchemaRevisionId, workflowId })
      setAcceptedChangeIds(new Set(proposal.changes.map(({ id }) => id)))
      setAcceptedRecordDescription(Boolean(proposal.recordDescription))
      setPending({
        ...proposal,
        original,
        workflowId,
        remove: removeOperation,
        ownership: marker.current,
      })
    },
    [schema, removeOperation],
  )

  const toggle = useCallback((changeId: string) => {
    setAcceptedChangeIds((current) => {
      if (!pending) return current
      return toggleAcceptedSchemaChange(pending.changes, current, changeId)
    })
  }, [pending])

  const toggleRecordDescription = useCallback(() => {
    setAcceptedRecordDescription((current) => !current)
  }, [])

  const apply = useCallback(() => {
    if (!pending || marker.current !== pending.ownership || !replay || !hasAnyChanges) return false
    const result = applyRecordDescription
      ? pending.ownership.apply(
          () => replay.nodes,
          '✦ Template updated via chat',
          pending.recordDescription!.after,
        )
      : pending.ownership.apply(
          () => replay.nodes,
          '✦ Template updated via chat',
        )
    if (!result.ok) {
      if (result.reason === 'stale') { appendMessage(result.message); reset() }
      else appendMessage(result.reason === 'duplicate-name'
        ? `Cannot apply the proposal: a sibling field already uses “${result.duplicateName}”.`
        : result.reason === 'no-draft' ? 'Cannot apply the proposal because no template draft is open.' : result.message)
      return false
    }
    appendMessage(
      `✓ ${totalAppliedCount} template change${totalAppliedCount === 1 ? '' : 's'} applied.`,
    )
    reset()
    return true
  }, [appendMessage, applyRecordDescription, hasAnyChanges, pending, replay, reset, totalAppliedCount])

  const discard = useCallback(() => {
    if (!pending || marker.current !== pending.ownership) return
    // Discard persists: the proposal's workflow goes, so a reload cannot bring it back. Apply does not delete — the
    // base moves, so the proposal no longer restores.
    if (pending.workflowId)
      void pending.remove(pending.workflowId).catch(() =>
        appendMessage('The proposal could not be discarded. It may return after a reload.'),
      )
    appendMessage('Okay — discarded, no changes made.')
    reset()
  }, [appendMessage, pending, reset])

  return {
    pending,
    acceptedChangeIds,
    acceptedRecordDescription,
    replay,
    canApply: hasAnyChanges && (pending?.ownership.validity().ok ?? false),
    start,
    toggle,
    toggleRecordDescription,
    apply,
    discard,
    reset,
  }
}
