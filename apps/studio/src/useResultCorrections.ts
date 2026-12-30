import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { deleteModelOperation, requestResultCorrections } from './api'
import { durableRequest, durableRoot } from './durableExtractionApi'
import type { ChatHistory, ChatView } from '../shared/schemaChat.contract'
import type { ResultCorrectionProposal } from '../shared/resultCorrection.contract'

/** The result a chat message corrects: the Extraction Results shows, at the snapshot it shows (null: its latest). */
export type CorrectionTarget = { extractionId: string; snapshotVersion: number | null }
export type CorrectionDocument = { sourceDocumentId: string; name: string }

/** The reply to a request to change results where there are none to change. */
export const NO_RESULTS_REPLY = 'This document has no results to change yet: extract it first, then say which values to change.'
const NOTHING_PROPOSED_REPLY = 'I could not tell which values to change: name the record and field, and the value they should hold.'

export type ResultCorrectionsTransport = {
  propose(
    target: CorrectionTarget,
    message: string,
    signal: AbortSignal,
    operationId: string,
    history: ChatHistory,
    view: ChatView | null,
    correctionToken?: string,
  ): Promise<ResultCorrectionProposal>
  saveValue(
    proposal: ResultCorrectionProposal,
    correction: ResultCorrectionProposal['corrections'][number],
  ): Promise<void>
  cancel(operationId: string): Promise<void>
}

export type ResultCorrections = {
  /** The proposal waiting for the researcher, with the request it answers (each its own number). */
  readonly pending: { request: number; proposal: ResultCorrectionProposal } | null
  /** A proposal is being asked for, or saved. */
  readonly busy: 'proposing' | 'saving' | null
  /** `view` is where the message was said (ADR 0043). */
  propose(message: string, history: ChatHistory, view?: ChatView | null, correctionToken?: string): Promise<void>
  /** Saves every proposed change as the researcher's correction of its value, as Results' own save does. */
  save(): Promise<void>
  discard(): void
  /** Stops a proposal being asked for. */
  stop(): void
  /** Waits for any in-flight correction save batch to complete, rejecting if any correction failed to save. */
  flush?(): Promise<void>
  /** True while a correction save batch is currently committing to persistence. */
  hasPending?(): boolean
  /** Results shows a result a message can change (ADR 0035). */
  readonly available?: boolean
  /** The exact Extraction and snapshot currently targeted by Results (null when none/read-only). */
  readonly target?: CorrectionTarget | null
  /** What the values could not meet but the template already holds, offered as a new run (ADR 0042): why, with the
   *  request it answers. Held until the researcher chooses, another proposal is asked for, or another result shows. */
  readonly rerun?: { request: number; reason: string } | null
  dismissRerun?(): void
}

const useIsomorphicLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect

function targetKeyOf(target: CorrectionTarget | null): string | null {
  return target ? `${target.extractionId}:${target.snapshotVersion ?? 'latest'}` : null
}

/**
 * The chat's corrections of the result Results shows (ADR 0035): a message's proposed changes, held until the
 * researcher saves or discards them. Saving goes through the correction save of Results, one value at a time, with the
 * revision the proposal read; a change that a newer correction overtook is refused and said, and the others stay saved.
 * A saved edit guides later Extractions in the project as an edit made in Results does: only the value the researcher
 * saved, never the conversation or the model's reasons.
 */
export function useResultCorrections({ target, document: activeDocument, say, onSaved, onTemplateChange, transport, expectedModels }: {
  target: CorrectionTarget | null
  /** Document currently shown in Results so async save/propose messages stay attributed to their origin document. */
  document?: CorrectionDocument | null
  /** Says something in the conversation, as the assistant (optionally pinned to an origin document). */
  say: (message: string, targetDocument?: CorrectionDocument | null) => void
  /** Reads the result again once corrections are saved. */
  onSaved: () => void
  /** Proposes the template change a request needs beyond the values it changes (ADR 0037), with the conversation
   *  through the request and an optional Desktop destination pin token. */
  onTemplateChange?: (instruction: string, history: ChatHistory, editToken?: string) => void
  transport?: ResultCorrectionsTransport
  expectedModels?: string
}): ResultCorrections {
  const transportRef = useRef(transport)
  const documentRef = useRef(activeDocument)
  useEffect(() => {
    transportRef.current = transport
    documentRef.current = activeDocument
  })
  const [pending, setPending] = useState<ResultCorrections['pending']>(null)
  const [busy, setBusy] = useState<ResultCorrections['busy']>(null)
  const [rerun, setRerun] = useState<ResultCorrections['rerun']>(null)
  const requests = useRef(0)
  const targetKey = targetKeyOf(target)
  const activeTargetKeyRef = useRef(targetKey)
  const requestSeqRef = useRef(0)
  const abortRef = useRef<{ controller: AbortController; operationId: string; seq: number; targetKey: string } | null>(null)
  const savingBatchRef = useRef<Promise<{ failed: string[]; total: number; saved: number }> | null>(null)
  useEffect(() => () => {
    requestSeqRef.current += 1
    abortRef.current?.controller.abort()
    abortRef.current = null
  }, [])
  // A proposal is for the result snapshot it was read from: switching Extraction, snapshot, or to read-only ends it
  // and immediately invalidates any in-flight request.
  const [proposedFor, setProposedFor] = useState(targetKey)
  if (proposedFor !== targetKey) {
    setProposedFor(targetKey)
    setPending(null)
    setRerun(null)
    if (busy === 'proposing') setBusy(null)
  }
  useIsomorphicLayoutEffect(() => {
    const previous = activeTargetKeyRef.current
    activeTargetKeyRef.current = targetKey
    if (previous === targetKey) return
    requestSeqRef.current += 1
    const running = abortRef.current
    if (running) {
      abortRef.current = null
      setBusy((current) => (current === 'proposing' ? null : current))
      running.controller.abort()
    }
  }, [targetKey])

  const propose = useCallback(async (message: string, history: ChatHistory, view: ChatView | null = null, correctionToken?: string) => {
    const originDocument = documentRef.current
    const sayOrigin = (text: string) => (originDocument === undefined ? say(text) : say(text, originDocument))
    if (!target) { sayOrigin(NO_RESULTS_REPLY); return }
    const expectedTargetKey = targetKeyOf(target)!
    abortRef.current?.controller.abort()
    const controller = new AbortController()
    const operationId = crypto.randomUUID()
    const seq = ++requestSeqRef.current
    activeTargetKeyRef.current = expectedTargetKey
    abortRef.current = { controller, operationId, seq, targetKey: expectedTargetKey }
    setPending(null)
    setRerun(null)
    setBusy('proposing')
    const isCurrent = () =>
      abortRef.current?.controller === controller &&
      requestSeqRef.current === seq &&
      activeTargetKeyRef.current === expectedTargetKey
    try {
      const activeTransport = transportRef.current
      const captured = activeTransport ? undefined : correctionToken ?? expectedModels
      const proposal = activeTransport
        ? await activeTransport.propose(target, message, controller.signal, operationId, history, view, correctionToken)
        : await requestResultCorrections(target, message, controller.signal, operationId, history, view, ...(captured ? [captured] : []))
      if (!isCurrent()) return
      if (
        proposal.extractionId !== target.extractionId ||
        (target.snapshotVersion !== null && proposal.snapshotVersion !== target.snapshotVersion)
      ) {
        return
      }
      const notes = proposal.dropped.length ? `\n\nLeft out: ${proposal.dropped.join(' ')}` : ''
      const templateChange = onTemplateChange ? proposal.templateChange ?? null : null
      const again = templateChange ? null : proposal.rerun ?? null
      if (proposal.corrections.length === 0 && !templateChange && !again) sayOrigin(`${proposal.reply ?? NOTHING_PROPOSED_REPLY}${notes}`)
      else {
        if (proposal.reply || notes) sayOrigin(`${proposal.reply ?? ''}${notes}`.trim())
        if (proposal.corrections.length > 0) setPending({ request: requests.current += 1, proposal })
      }
      // What the values cannot meet but the template already holds is offered as a new run, after the changes.
      if (again) setRerun({ request: requests.current += 1, reason: again })
      // What the template cannot hold is proposed as a template change, after any changes to the values themselves.
      if (templateChange) {
        const editToken = proposal.editToken ?? captured
        if (editToken !== undefined) {
          onTemplateChange!(templateChange, [...history, { role: 'user', text: message }], editToken)
        } else {
          onTemplateChange!(templateChange, [...history, { role: 'user', text: message }])
        }
      }
    } catch (err) {
      if (!isCurrent()) return
      if (!(typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError'))
        sayOrigin(`Request failed: ${err instanceof Error ? err.message : 'the changes could not be proposed.'}`)
    } finally {
      if (abortRef.current?.controller === controller && requestSeqRef.current === seq) {
        abortRef.current = null
        setBusy(null)
      }
    }
  }, [expectedModels, onTemplateChange, say, target])

  const save = useCallback(async () => {
    if (!pending || busy || savingBatchRef.current || !target) return
    const { proposal } = pending
    if (
      proposal.extractionId !== target.extractionId ||
      (target.snapshotVersion !== null && proposal.snapshotVersion !== target.snapshotVersion)
    ) {
      setPending(null)
      return
    }
    const originDocument = documentRef.current
    const sayOrigin = (text: string) => (originDocument === undefined ? say(text) : say(text, originDocument))
    setBusy('saving')
    const run = (async () => {
      const failed: string[] = []
      for (const correction of proposal.corrections) {
        try {
          const activeTransport = transportRef.current
          if (activeTransport) {
            await activeTransport.saveValue(proposal, correction)
          } else {
            await durableRequest(`${durableRoot(proposal.extractionId)}/values/${encodeURIComponent(correction.valueId)}`, {
              expectedRevision: correction.expectedRevision,
              snapshotVersion: proposal.snapshotVersion,
              action: correction.action,
              ...(correction.action === 'EDITED' ? { value: correction.value } : {}),
              evidence: [],
              included: true,
            })
          }
        } catch (err) {
          failed.push(`${correction.label}: ${err instanceof Error ? err.message : 'not saved'}`)
        }
      }
      const saved = proposal.corrections.length - failed.length
      setBusy(null)
      setPending(null)
      if (saved > 0) onSaved()
      sayOrigin(failed.length === 0
        ? `Saved ${saved === 1 ? 'the change' : `${saved} changes`} to the results.`
        : `Saved ${saved} of ${proposal.corrections.length} changes. Not saved: ${failed.join(' ')}`)
      return { failed, total: proposal.corrections.length, saved }
    })()
    savingBatchRef.current = run
    try {
      await run
    } finally {
      if (savingBatchRef.current === run) savingBatchRef.current = null
    }
  }, [busy, onSaved, pending, say, target])

  const flush = useCallback(async () => {
    const inflight = savingBatchRef.current
    if (!inflight) return
    const result = await inflight
    if (result.failed.length > 0) {
      throw new Error(
        `Saved ${result.saved} of ${result.total} result corrections. Not saved: ${result.failed.join(' ')}`,
      )
    }
  }, [])

  const hasPending = useCallback(() => savingBatchRef.current !== null, [])

  const discard = useCallback(() => {
    if (savingBatchRef.current !== null) return
    setPending(null)
  }, [])
  const dismissRerun = useCallback(() => { setRerun(null) }, [])
  const stop = useCallback(() => {
    const running = abortRef.current
    if (!running) return
    requestSeqRef.current += 1
    abortRef.current = null
    setBusy(null)
    const activeTransport = transportRef.current
    const cancelRequest = activeTransport
      ? activeTransport.cancel(running.operationId)
      : deleteModelOperation(`correct:${running.operationId}`)
    void cancelRequest.catch(() => {})
    running.controller.abort()
  }, [])

  return { pending, busy, propose, save, discard, stop, flush, hasPending, available: target !== null, target, rerun, dismissRerun }
}
