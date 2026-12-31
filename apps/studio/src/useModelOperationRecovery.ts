import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ModelOperation } from '../shared/modelOperation.contract'
import { deriveSchemaProposal, type DerivedProposal } from '../shared/schemaChanges'
import { ApiRequestError, deleteModelOperation, listModelOperations } from './api'
import { requestModelKeyResend } from './auth/authenticatedFetch'
import type { SchemaEditorController } from './currentSchemaRevision'
import { planRecovery, recoveryView, type RecoveryPlan } from './modelOperationRecovery'
import type { SchemaProposalReview } from './useSchemaProposalReview'

const POLL_MS = 2_000
/** A first listing that fails is tried again with backoff: a page loaded during a brief outage still finds its work. */
const FIRST_LISTING_RETRIES_MS = [2_000, 4_000, 8_000, 16_000, 32_000] as const

export type ModelOperationTransport = {
  list: typeof listModelOperations
  remove: typeof deleteModelOperation
}

const webOperations: ModelOperationTransport = { list: listModelOperations, remove: deleteModelOperation }

export type RecoveryOptions = {
  transport?: ModelOperationTransport
  enabled?: boolean
  schema: SchemaEditorController
  proposalReview: SchemaProposalReview
  /** A review or a request is under way in the panel: nothing is restored until it ends. */
  busy: boolean
  appendMessage(message: string): void
  onReopened?(proposal: DerivedProposal): void
}

const live = (operation: ModelOperation) => operation.status === 'QUEUED' || operation.status === 'RUNNING'

/**
 * What the schema panel does on load (spec, *What the schema panel does on load*): lists the scope's operations once,
 * shows and polls the running ones, saves the newest finished generation onto its base, reopens the newest unreviewed
 * proposal, and asks for a key resend once per operation that stopped for lack of a key. An operation that finishes
 * while the panel is busy is reconsidered when the panel is idle again.
 */
export function useModelOperationRecovery({
  schema, proposalReview, busy, appendMessage, onReopened, transport = webOperations, enabled = true,
}: RecoveryOptions) {
  // The controller survives template changes. Each visit gets a fresh listing,
  // even when switching back to a template whose previous poll is still pending.
  const readTemplate = () => schema.snapshot().extractionSchemaId
  const extractionSchemaId = useSyncExternalStore(schema.subscribe, readTemplate, readTemplate)
  // Closing a field or historical preview leaves both the chat and the template ID unchanged.
  const readBusy = () => recoveryView(schema.snapshot(), busy).busy
  const blocked = useSyncExternalStore(schema.subscribe, readBusy, readBusy)
  const visit = useMemo(() => ({ schema, extractionSchemaId, transport }), [schema, extractionSchemaId, transport])
  const [listing, setListing] = useState<{
    visit: typeof visit
    running: readonly ModelOperation[]
  } | null>(null)
  const running = enabled && listing?.visit === visit ? listing.running : []
  const latest = useRef({ proposalReview, busy, appendMessage, onReopened })
  useEffect(() => {
    latest.current = { proposalReview, busy, appendMessage, onReopened }
  })
  /** Set by the recovery effect: acts on the operations that finished while the panel was busy. */
  const reconsider = useRef<(() => Promise<void>) | null>(null)
  useEffect(() => {
    if (!blocked) void reconsider.current?.()
  }, [blocked])

  useEffect(() => {
    if (!enabled) return
    const scope = schema.operationScope() // fixed at load: the operations this page found live in it
    if (!scope || scope.extractionSchemaId !== visit.extractionSchemaId) return
    const abort = new AbortController()
    const watched = new Set<string>() // running at load; this tab acts on them when they settle
    const resent = new Set<string>()
    const superseded = new Set<string>()
    let order: Pick<ModelOperation, 'workflowId' | 'baseSchemaRevisionId'>[] = []
    // Listings are newest first. An earlier operation that is still running remains visible and
    // stoppable, but finishing late must not replace a choice already offered on the same base.
    function rememberChoice(chosen: Pick<ModelOperation, 'workflowId' | 'baseSchemaRevisionId'>) {
      superseded.add(chosen.workflowId)
      const index = order.findIndex(item => item.workflowId === chosen.workflowId)
      // A new local request might not have appeared in any listing yet.
      for (const older of order.slice(index + 1)) {
        if (older.baseSchemaRevisionId === chosen.baseSchemaRevisionId) superseded.add(older.workflowId)
      }
    }
    const atStart = schema.snapshot().presentedOperation
    let presented = atStart
    const unsubscribe = schema.subscribe(() => {
      const next = schema.snapshot().presentedOperation
      if (next && next !== presented) {
        presented = next
        rememberChoice(next)
      }
    })
    let deferred: ModelOperation[] = [] // finished while busy; acted on once idle
    let timer: ReturnType<typeof setTimeout> | undefined
    let first = true
    let firstFailures = 0

    /** Plans over `found` with the panel's current state and acts, or defers the finished ones while busy. */
    const consider = async (found: readonly ModelOperation[]): Promise<RecoveryPlan> => {
      const { proposalReview, busy, appendMessage, onReopened } = latest.current
      const snapshot = schema.snapshot()
      const view = recoveryView(snapshot, busy)
      const eligible = found.filter(operation => operation.status !== 'SUCCEEDED' || !superseded.has(operation.workflowId))
      const original = snapshot.draft?.schemaNodes ?? []
      let proposal: DerivedProposal | undefined
      const plan = planRecovery(eligible, view, response => {
        // An answer that changes nothing must not hide another edit still waiting for review.
        const candidate = deriveSchemaProposal(original, response, snapshot.draft?.recordDescription)
        if (!candidate.changes.length && !candidate.issues.length && !candidate.recordDescription) return false
        proposal = candidate
        return true
      })
      for (const workflowId of plan.keyMissing) {
        if (resent.has(workflowId)) continue
        resent.add(workflowId)
        requestModelKeyResend() // a 200 listing never reaches authenticatedFetch's 409 hook
      }
      if (view.busy) {
        deferred = eligible.filter((operation) => operation.status === 'SUCCEEDED')
        return plan
      }
      deferred = []
      if (plan.saveGeneration) {
        const generation = plan.saveGeneration
        const adopted = await schema.restoreGeneration(
          generation.template, generation.baseSchemaRevisionId, generation.sourceCoverage, generation.fieldDescriptions,
          generation.recordScope, base => transport.remove(generation.workflowId, { discardNoteRewritesFor: base }), generation.workflowId,
        )
        if (adopted) rememberChoice(generation)
      } else if (plan.reopenProposal && proposal) {
        // The draft is clean on the acknowledged base, so the draft-version guard still holds.
        proposalReview.start(proposal, original, snapshot.draftVersion, plan.reopenProposal.baseSchemaRevisionId, plan.reopenProposal.workflowId)
        rememberChoice(plan.reopenProposal)
        onReopened?.(proposal)
        appendMessage(`Reopened the proposal for “${plan.reopenProposal.instruction}”.`)
      }
      return plan
    }
    reconsider.current = async () => {
      if (abort.signal.aborted || deferred.length === 0) return
      const candidates = deferred
      deferred = []
      await consider(candidates)
    }

    const act = async () => {
      let listed: ModelOperation[]
      try {
        listed = await transport.list(scope, abort.signal)
      } catch (error) {
        if (abort.signal.aborted) return
        // The scope is gone (deleted, or never this account's): nothing to restore, now or later.
        if (error instanceof ApiRequestError && error.status === 404) {
          watched.clear()
          deferred = []
          setListing(null)
          return
        }
        if (first) {
          const delay = FIRST_LISTING_RETRIES_MS[firstFailures]
          firstFailures += 1
          if (delay !== undefined) timer = setTimeout(() => void act(), delay)
        } else if (watched.size > 0) {
          timer = setTimeout(() => void act(), POLL_MS)
        }
        return
      }
      if (abort.signal.aborted) return
      order = listed.map(({ workflowId, baseSchemaRevisionId }) => ({ workflowId, baseSchemaRevisionId }))
      // A slow or retried first listing may no longer include a local choice already dismissed.
      // Without its position, do not automatically apply results on that base during this visit.
      if (first && presented && presented !== atStart) rememberChoice(presented)
      const pendingId = latest.current.proposalReview.pending?.workflowId
      for (const item of order) {
        if (item.workflowId === pendingId || superseded.has(item.workflowId)) rememberChoice(item)
      }
      // Keep deferred completions in listing order while other operations run.
      // A missing operation goes away. Once acted on, it cannot be restored by a later poll.
      const found = first ? listed : listed.filter(operation =>
        watched.has(operation.workflowId) || deferred.some(item => item.workflowId === operation.workflowId))
      if (first) {
        for (const operation of listed) if (live(operation)) watched.add(operation.workflowId)
      } else {
        for (const workflowId of [...watched]) if (!listed.some((operation) => operation.workflowId === workflowId)) watched.delete(workflowId)
      }
      first = false
      const plan = await consider(found)
      if (abort.signal.aborted) return
      for (const operation of found) if (!live(operation)) watched.delete(operation.workflowId)
      setListing({ visit, running: plan.running.filter((operation) => watched.has(operation.workflowId)) })
      if (watched.size > 0) timer = setTimeout(() => void act(), POLL_MS)
    }
    void act()
    return () => {
      unsubscribe()
      abort.abort()
      clearTimeout(timer)
      reconsider.current = null
    }
  }, [enabled, schema, transport, visit])

  const stop = useCallback((workflowId: string) => {
    // The next poll sees a stopped operation and drops its row; a cancel Studio did not confirm is said, and the row
    // stays for another Stop.
    void transport.remove(workflowId, { stopOnly: true }).catch(() =>
      latest.current.appendMessage('The request could not be stopped. It may still be running.'),
    )
  }, [transport])
  return { running, stop }
}
