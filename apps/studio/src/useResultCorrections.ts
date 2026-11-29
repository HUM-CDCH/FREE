import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { deleteModelOperation, requestResultCorrections } from './api'
import { durableRequest, durableRoot } from './durableExtractionApi'
import type { ChatHistory, ChatView } from '../shared/schemaChat.contract'
import type { ResultCorrectionProposal } from '../shared/resultCorrection.contract'

/** The result a chat message corrects: the Extraction Results shows, at the snapshot it shows (null: its latest). */
export type CorrectionTarget = { extractionId: string; snapshotVersion: number | null }

/** The reply to a request to change results where there are none to change. */
export const NO_RESULTS_REPLY = 'This document has no results to change yet: extract it first, then say which values to change.'
const NOTHING_PROPOSED_REPLY = 'I could not tell which values to change: name the record and field, and the value they should hold.'

export type ResultCorrections = {
  /** The proposal waiting for the researcher, with the request it answers (each its own number). */
  readonly pending: { request: number; proposal: ResultCorrectionProposal } | null
  /** A proposal is being asked for, or saved. */
  readonly busy: 'proposing' | 'saving' | null
  /** `view` is where the message was said (ADR 0043). */
  propose(message: string, history: ChatHistory, view?: ChatView | null): Promise<void>
  /** Saves every proposed change as the researcher's correction of its value, as Results' own save does. */
  save(): Promise<void>
  discard(): void
  /** Stops a proposal being asked for. */
  stop(): void
  /** Results shows a result a message can change (ADR 0035). */
  readonly available?: boolean
  /** What the values could not meet but the template already holds, offered as a new run (ADR 0042): why, with the
   *  request it answers. Held until the researcher chooses, another proposal is asked for, or another result shows. */
  readonly rerun?: { request: number; reason: string } | null
  dismissRerun?(): void
}

type PendingCorrection = NonNullable<ResultCorrections['pending']>
type RerunOffer = NonNullable<ResultCorrections['rerun']>
type CorrectionPhase =
  | { phase: 'idle' }
  | { phase: 'proposing'; controller: AbortController; operationId: string }
  | { phase: 'reviewing' | 'saving'; pending: PendingCorrection; rerun: RerunOffer | null }
  | { phase: 'offering-rerun'; rerun: RerunOffer }

const IDLE: CorrectionPhase = { phase: 'idle' }

function proposalReady(pending: PendingCorrection | null, rerun: RerunOffer | null): CorrectionPhase {
  if (pending) return { phase: 'reviewing', pending, rerun }
  if (rerun) return { phase: 'offering-rerun', rerun }
  return IDLE
}

/**
 * The chat's corrections of the result Results shows (ADR 0035): a message's proposed changes, held until the
 * researcher saves or discards them. Saving goes through the correction save of Results, one value at a time, with the
 * revision the proposal read; a change that a newer correction overtook is refused and said, and the others stay saved.
 * A saved edit guides later Extractions in the project as an edit made in Results does: only the value the researcher
 * saved, never the conversation or the model's reasons.
 */
export function useResultCorrections({ target, say, onSaved, onTemplateChange }: {
  target: CorrectionTarget | null
  /** Says something in the conversation, as the assistant. */
  say: (message: string) => void
  /** Reads the result again once corrections are saved. */
  onSaved: () => void
  /** Proposes the template change a request needs beyond the values it changes (ADR 0037), with the conversation
   *  through the request. */
  onTemplateChange?: (instruction: string, history: ChatHistory) => void
}): ResultCorrections {
  const scope = target && `${target.extractionId}:${target.snapshotVersion ?? 'latest'}`
  const [shownScope, setShownScope] = useState(scope)
  const [state, setState] = useState<CorrectionPhase>(IDLE)
  const current = useRef(state)
  const currentScope = useRef(scope)
  const requests = useRef(0)

  const transition = useCallback((phase: CorrectionPhase) => {
    current.current = phase
    setState(phase)
  }, [])

  if (shownScope !== scope) {
    setShownScope(scope)
    setState(IDLE)
  }
  useLayoutEffect(() => {
    currentScope.current = scope
    return () => {
      const previous = current.current
      current.current = IDLE
      currentScope.current = null
      if (previous.phase === 'proposing') previous.controller.abort()
    }
  }, [scope])

  const propose = useCallback(async (message: string, history: ChatHistory, view: ChatView | null = null) => {
    if (!target) { say(NO_RESULTS_REPLY); return }
    if (currentScope.current !== scope) return
    const previous = current.current
    const operation = { phase: 'proposing' as const, controller: new AbortController(), operationId: crypto.randomUUID() }
    transition(operation)
    if (previous.phase === 'proposing') previous.controller.abort()
    let proposal: ResultCorrectionProposal
    try {
      proposal = await requestResultCorrections(target, message, operation.controller.signal, operation.operationId, history, view)
    } catch (error) {
      if (current.current !== operation) return
      transition(IDLE)
      if (!operation.controller.signal.aborted)
        say(`Request failed: ${error instanceof Error ? error.message : 'the changes could not be proposed.'}`)
      return
    }
    if (current.current !== operation) return
    const notes = proposal.dropped.length ? `\n\nLeft out: ${proposal.dropped.join(' ')}` : ''
    const templateChange = onTemplateChange ? proposal.templateChange ?? null : null
    const again = templateChange ? null : proposal.rerun ?? null
    const pending = proposal.corrections.length ? { request: ++requests.current, proposal } : null
    const rerun = again ? { request: ++requests.current, reason: again } : null
    transition(proposalReady(pending, rerun))
    if (!pending && !templateChange && !again) say(`${proposal.reply ?? NOTHING_PROPOSED_REPLY}${notes}`)
    else if (proposal.reply || notes) say(`${proposal.reply ?? ''}${notes}`.trim())
    if (templateChange) onTemplateChange!(templateChange, [...history, { role: 'user', text: message }])
  }, [onTemplateChange, say, scope, target, transition])

  const save = useCallback(async () => {
    const previous = current.current
    if (previous.phase !== 'reviewing' || currentScope.current !== scope) return
    const { pending } = previous
    const { proposal } = pending
    transition({ ...previous, phase: 'saving' })
    const failed: string[] = []
    for (const correction of proposal.corrections) {
      try {
        await durableRequest(`${durableRoot(proposal.extractionId)}/values/${encodeURIComponent(correction.valueId)}`, {
          expectedRevision: correction.expectedRevision,
          snapshotVersion: proposal.snapshotVersion,
          action: correction.action,
          ...(correction.action === 'EDITED' ? { value: correction.value } : {}),
          evidence: [],
          included: true,
        })
      } catch (err) {
        failed.push(`${correction.label}: ${err instanceof Error ? err.message : 'not saved'}`)
      }
    }
    const saved = proposal.corrections.length - failed.length
    const active = current.current
    if (active.phase === 'saving' && active.pending === pending) transition(proposalReady(null, active.rerun))
    if (currentScope.current !== scope) return
    if (saved > 0) onSaved()
    say(failed.length === 0
      ? `Saved ${saved === 1 ? 'the change' : `${saved} changes`} to the results.`
      : `Saved ${saved} of ${proposal.corrections.length} changes. Not saved: ${failed.join(' ')}`)
  }, [onSaved, say, scope, transition])

  const discard = useCallback(() => {
    const active = current.current
    if (active.phase === 'reviewing') transition(proposalReady(null, active.rerun))
  }, [transition])

  const dismissRerun = useCallback(() => {
    const active = current.current
    if (active.phase === 'offering-rerun') transition(IDLE)
    else if (active.phase === 'reviewing' || active.phase === 'saving') transition({ ...active, rerun: null })
  }, [transition])

  const stop = useCallback(() => {
    const active = current.current
    if (active.phase !== 'proposing') return
    transition(IDLE)
    void deleteModelOperation(`correct:${active.operationId}`).catch(() => {})
    active.controller.abort()
  }, [transition])

  return {
    pending: 'pending' in state ? state.pending : null,
    busy: state.phase === 'proposing' || state.phase === 'saving' ? state.phase : null,
    rerun: 'rerun' in state ? state.rerun : null,
    propose, save, discard, stop, available: target !== null, dismissRerun,
  }
}
