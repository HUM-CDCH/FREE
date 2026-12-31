import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { SchemaNode } from 'extraction/schema'
import { deleteModelOperation, requestSchemaChat, requestSchemaEdit, type SchemaModelContext, type SourceModelContext } from './api'
import type { ChatHistory, ChatView, ChatWhere, SchemaChatReply } from '../shared/schemaChat.contract'
import type { SchemaEditResponse } from '../shared/schemaEdit.contract'
import { offerText, type ChatOffer } from './chatGuide'
import type { SchemaEditorController } from './currentSchemaRevision'
import { deriveSchemaProposal } from '../shared/schemaChanges'
import { useSchemaInstructions, type SchemaInstruction, type SchemaInstructions } from './useSchemaInstructions'
import type { CorrectionDocument, CorrectionTarget } from './useResultCorrections'
import { useSchemaProposalReview, type SchemaProposalReview } from './useSchemaProposalReview'
import { useModelOperationRecovery, type ModelOperationTransport } from './useModelOperationRecovery'
import { schemaAncestorIds } from './schemaEditorTree'
import { boundedHistory, useProjectChatLog, type ProjectChatTransport } from './projectChat'
import { PROJECT_CHAT_TEXT_LIMIT, type ProjectChatEntry } from '../shared/projectChat.contract'

export type SchemaChatTransport = {
  chat: (
    context: SourceModelContext,
    message: string,
    signal: AbortSignal,
    operationId: string,
    history: ChatHistory,
    offer: string | null,
    capturedTargets?: unknown,
  ) => Promise<SchemaChatReply>
  edit: (
    context: SchemaModelContext,
    instruction: string,
    signal: AbortSignal,
    operationId: string,
    history: ChatHistory,
    offer: string | null,
    direct: boolean,
    where: ChatWhere | null,
    editToken?: string,
    capturedTargets?: unknown,
  ) => Promise<SchemaEditResponse>
  /** Optional synchronous snapshot of active provider targets captured before pre-IPC autosave flushes. */
  captureTargets?: () => unknown
  cancelOperation: (operationId: string) => Promise<void>
  projectChat?: ProjectChatTransport
  disableRecovery?: boolean
  modelOperations?: ModelOperationTransport
}

const EMPTY_NODES: SchemaNode[] = []
const useIsomorphicLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect
function isRejectedSecretError(err: unknown): boolean {
  if (typeof err === 'string') return err === 'secret_in_message'
  if (typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === 'secret_in_message') {
    return true
  }
  if (err instanceof Error) {
    return err.message === 'secret_in_message' || /remove the api key/i.test(err.message)
  }
  return false
}

/** The reply when the researcher turns down what was offered and asks for nothing else (no action). */
export const NO_ACTION_REPLY = 'If you need help, please use the chat box below.'
/** The reply to a request to extract before there is a template to extract with. */
export const NO_TEMPLATE_REPLY = 'There is no template yet: generate one first, then extract.'
/** The reply to a request to change results before there is a template, so before any result. */
export const NO_TEMPLATE_RESULTS_REPLY = 'There are no results yet: generate a template and extract, then say which values to change.'
/** How the chat says a template change it proposes for a request to change results (ADR 0037). */
export const TEMPLATE_CHANGE_INTRO = 'This needs a change to the template: '
/** The reply when that change leaves the template as it was. */
export const TEMPLATE_CHANGE_NONE_REPLY = 'The template already covers this. To extract again, use the step below.'

/** A message asked Studio to make the template (again), agreed to what the chat offered beside it (`offer`), or asked
 *  to change particular results (`correct`, with what was `said`): the request, until the page carries it out (ADR 0034,
 *  ADR 0035). */
export type HeardRequest = {
  action: 'generate' | 'confirm' | 'correct'
  offer: ChatOffer | null
  generateToken?: string
  extractToken?: string
  said?: {
    message: string
    history: ChatHistory
    target?: CorrectionTarget | null
    view?: ChatView | null
    correctionToken?: string
  }
}

/** A conversation entry: a message, a guided step the researcher answered (its title and the choice made), or the
 *  Source Document the researcher turned to before what follows was said. */
export type ChatMsg =
  | { role: 'user' | 'assistant'; text: string }
  | { role: 'step'; title: string; choice: string }
  | { role: 'document'; sourceDocumentId: string; name: string }
  /** Where an instruction (or an answered question) kept for generation was said: shown from the instructions by its id. */
  | { role: 'instruction'; id: string }

/** Where a chat is kept: its Project Context, and the Source Document open now. */
export type ChatScope = { projectContextId: string; sourceDocumentId: string; name: string }

/** Truncates a string to at most `limit` UTF-16 code units without ever leaving a lone surrogate. */
function sliceUtf16Safe(text: string, limit: number): string {
  const safe = typeof text.toWellFormed === 'function' ? text.toWellFormed() : text
  if (safe.length <= limit) return safe
  let end = limit
  if (end > 0) {
    const code = safe.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end -= 1
  }
  return safe.slice(0, end)
}
const clamp = (text: string) => sliceUtf16Safe(text, PROJECT_CHAT_TEXT_LIMIT)
function chatEntry(message: ChatMsg): ProjectChatEntry {
  switch (message.role) {
    case 'step': return { kind: 'step', title: sliceUtf16Safe(message.title, 500), choice: sliceUtf16Safe(message.choice, 500) }
    case 'document': return { kind: 'document', sourceDocumentId: message.sourceDocumentId, name: sliceUtf16Safe(message.name, 500) }
    case 'instruction': throw new Error('An instruction is kept by its own entry.')
    default: return { kind: 'message', role: message.role, text: clamp(message.text) }
  }
}
/**
 * Builds chronological model chat history from the conversation transcript and kept instructions,
 * preserving every document-turn note in place beside the pre- and post-template messages (ADR 0028).
 */
function buildChatHistory(messages: readonly ChatMsg[], instructionItems: readonly SchemaInstruction[]): ChatHistory {
  const byId = new Map(instructionItems.map((item) => [item.id, item]))
  const seen = new Set<string>()
  const timeline: ChatHistory = messages.flatMap((message): ChatHistory => {
    if (message.role === 'instruction') {
      const item = byId.get(message.id)
      if (!item) return []
      seen.add(item.id)
      return [
        { role: 'user', text: item.text },
        { role: 'assistant', text: item.answer ?? 'Recorded as an instruction for template generation.' },
      ]
    }
    if (message.role === 'step') {
      return [{ role: 'note', text: `The researcher chose “${message.choice}” at the step “${message.title}”.` }]
    }
    if (message.role === 'document') {
      return [{ role: 'note', text: `The researcher turned to the Source Document “${message.name}”.` }]
    }
    return [message]
  })
  const unplaced: ChatHistory = instructionItems
    .filter((item) => !seen.has(item.id))
    .flatMap((item): ChatHistory => [
      { role: 'user', text: item.text },
      { role: 'assistant', text: item.answer ?? 'Recorded as an instruction for template generation.' },
    ])
  return unplaced.length > 0 ? [...unplaced, ...timeline] : timeline
}

export type SchemaChat = {
  readonly instructions: SchemaInstructions
  readonly messages: readonly ChatMsg[]
  readonly input: string
  setInput(value: string): void
  /** An edit request is running. */
  readonly loading: boolean
  /** The pre-generation message whose reply is coming, and why the last one got none. */
  readonly asking: string | null
  readonly askError: string | null
  readonly proposalReview: SchemaProposalReview
  readonly recovery: Pick<ReturnType<typeof useModelOperationRecovery>, 'running' | 'stop'>
  /** The researcher's open or collapse of the conversation; null keeps the host's default. */
  /** Some of the conversation could not be saved with the project yet. */
  readonly unsaved: boolean
  readonly drawerOpen: boolean | null
  setDrawerOpen(open: boolean | null): void
  /** Groups to expand so a proposal's changes show; `seq` changes with every request. */
  readonly revealed: { seq: number; ids: ReadonlySet<string> }
  /** Sends an edit request after the first schema: answered, a proposal to review, or a request for the page. `offer`
   *  is the step the chat shows beside it, which a "yes" agrees to; `where` is where it was said (ADR 0040);
   *  `correctionTarget` pins the displayed Results snapshot when sent (ADRs 0035, 0040). */
  send(text: string, offer?: ChatOffer | null, where?: ChatWhere | null, correctionTarget?: CorrectionTarget | null): Promise<void>
  /** Proposes a template change the chat decided a request to change results needs (ADR 0037): said as the
   *  assistant's, sent with the conversation before it, and proposed as it is. Its proposal offers a run with it. */
  proposeTemplateChange(instruction: string, history: ChatHistory, editToken?: string): Promise<void>
  /** The pending proposal is a template change for a request to change results: applying it may run the extraction. */
  readonly proposalReruns: boolean
  /** Sends the instructions draft, or `message` from a step, before the first schema: a question is answered, a request
   *  is the page's, anything else kept. */
  ask(message?: string, offer?: ChatOffer | null): Promise<void>
  /** Stops waiting for `ask`'s reply: the message goes back to the composer, unsent. */
  stopAsking(): void
  /** Stops a running edit request: the message is taken back from the conversation into the composer. */
  cancel(): void
  /** True when the proposal was applied. */
  apply(): boolean
  discard(): void
  appendMessage(message: string, targetDocument?: CorrectionDocument | null): void
  appendStep(title: string, choice: string): void
  /** A message asked for the extraction to run: its request, until the researcher chooses what to extract. */
  readonly extractRequest: number | null
  clearExtractRequest(): void
  /** A message asked to make the template (again), agreed to the step beside it or asked to change particular results:
   *  the page carries it out. */
  readonly heard: HeardRequest | null
  clearHeard(): void
  /** Stops a running request and drops the proposal; with `clearConversation` also the conversation and instructions. */
  reset(clearConversation?: boolean): void
  /** Clears the conversation where it is kept, then here: every message, instruction, step and document turn. Rejects,
   *  changing nothing shown, when the stored chat could not be cleared. */
  clearConversation(): Promise<void>
  /** Drains all queued and in-flight persistent project-chat writes; rejects if a retryable write fails. */
  flush?: () => Promise<void>
  /** True while project-chat appends, deletes, or retryable errors remain pending. */
  hasPending?: () => boolean
}

/**
 * The schema chat's state, lifted out of the panel so a host can show the conversation beside any tab: the
 * instructions conversation before the first schema, the edit chat after it, its proposal review, and the recovery of
 * requests a reload left running.
 */
export function useSchemaChat({ schema, sourceRepresentationId, scope = null, transport, expectedModels, maxMessageLength = PROJECT_CHAT_TEXT_LIMIT }: {
  schema: SchemaEditorController
  sourceRepresentationId?: string
  /** Kept with this Project Context, read back when the chat opens again; without it the chat lasts as long as the page. */
  scope?: ChatScope | null
  transport?: SchemaChatTransport
  expectedModels?: string
  /** Maximum characters accepted for a user message before sending (defaults to PROJECT_CHAT_TEXT_LIMIT). */
  maxMessageLength?: number
}): SchemaChat {
  const transportRef = useRef(transport)
  useEffect(() => {
    transportRef.current = transport
  })
  const [messages, setMessages] = useState<ChatMsg[]>([])
  const [askError, setAskError] = useState<string | null>(null)
  const silentlyDroppedIdsRef = useRef(new Set<string>())
  const entryMsgByIdRef = useRef(new Map<string, ChatMsg>())
  const entryDocByMsgRef = useRef(new WeakMap<ChatMsg, { sourceDocumentId: string; name: string }>())
  const repairedDocMarkersRef = useRef(new Set<ChatMsg>())
  const removeInstructionRef = useRef<(id: string) => void>(() => {})
  const syncShownDocumentRef = useRef<(docId: string | null) => void>(() => {})
  const handleCommittedEntries = useCallback(
    (entries: readonly { id: string; entry: ProjectChatEntry }[]) => {
      for (const { id, entry } of entries) {
        entryMsgByIdRef.current.delete(id)
        if (entry.kind === 'document') {
          for (const marker of repairedDocMarkersRef.current) {
            if (marker.role === 'document' && marker.sourceDocumentId === entry.sourceDocumentId) {
              repairedDocMarkersRef.current.delete(marker)
            }
          }
        }
      }
    },
    [],
  )
  const handleRejectedEntries = useCallback(
    (entries: readonly { id: string; entry: ProjectChatEntry }[], error: unknown) => {
      const rejectedInstructionIds = new Set<string>()
      const rejectedObjects = new Set<ChatMsg>()
      let removedDocumentTurn = false
      for (const { id, entry } of entries) {
        const exactMsg = entryMsgByIdRef.current.get(id)
        entryMsgByIdRef.current.delete(id)
        if (exactMsg) {
          rejectedObjects.add(exactMsg)
          if (exactMsg.role === 'document') removedDocumentTurn = true
        }
        if (entry.kind === 'document') removedDocumentTurn = true
        if (entry.kind === 'instruction') {
          rejectedInstructionIds.add(id)
          silentlyDroppedIdsRef.current.add(id)
          removeInstructionRef.current(id)
        }
      }
      const errorMessage = error instanceof Error
        ? error.message
        : typeof error === 'string' && error
          ? error
          : 'Remove the API key from your message before sending.'
      setAskError(errorMessage)
      setMessages((current) => {
        const filtered = current.filter((message) => {
          if (rejectedObjects.has(message)) return false
          if (message.role === 'instruction' && rejectedInstructionIds.has(message.id)) return false
          return true
        })
        if (!removedDocumentTurn) {
          return [...filtered, { role: 'assistant', text: `Error: ${errorMessage}` }]
        }
        // First prune any previously repaired (not yet committed) document marker whose entries were all rejected.
        const pruned = filtered.filter((message, index) => {
          if (message.role !== 'document' || !repairedDocMarkersRef.current.has(message)) return true
          for (let next = index + 1; next < filtered.length; next += 1) {
            const candidate = filtered[next]!
            if (candidate.role === 'document') break
            if (entryDocByMsgRef.current.get(candidate)?.sourceDocumentId === message.sourceDocumentId) {
              return true
            }
          }
          repairedDocMarkersRef.current.delete(message)
          return false
        })
        // Restore a document marker before any surviving entry whose own document marker was removed
        // because an earlier queued group for the same document was rejected (Round 13 #8).
        const repaired: ChatMsg[] = []
        let activeDoc: string | null = null
        for (const message of pruned) {
          if (message.role === 'document') {
            if (message.sourceDocumentId === activeDoc && repairedDocMarkersRef.current.has(message)) {
              repairedDocMarkersRef.current.delete(message)
              continue
            }
            activeDoc = message.sourceDocumentId
            repaired.push(message)
            continue
          }
          const ownDoc = entryDocByMsgRef.current.get(message)
          if (ownDoc && ownDoc.sourceDocumentId !== activeDoc) {
            const restored: ChatMsg = { role: 'document', sourceDocumentId: ownDoc.sourceDocumentId, name: ownDoc.name }
            repairedDocMarkersRef.current.add(restored)
            repaired.push(restored)
            activeDoc = ownDoc.sourceDocumentId
          }
          repaired.push(message)
        }
        syncShownDocumentRef.current(activeDoc)
        return [...repaired, { role: 'assistant', text: `Error: ${errorMessage}` }]
      })
    },
    [],
  )
  const log = useProjectChatLog(scope?.projectContextId ?? null, transport?.projectChat, {
    onCommitted: handleCommittedEntries,
    onRejected: handleRejectedEntries,
  })
  const { keep: keepEntries, remove: removeEntry, clear: clearLog } = log
  // Always pair entries with their originating document marker in one atomic queue call; `useProjectChatLog`
  // deduplicates redundant markers at dispatch time ONLY after the preceding document marker commits (ADR 0028).
  const keep = useCallback(
    (shown: readonly ChatMsg[], originDocument?: { sourceDocumentId: string; name: string } | null) => {
      if (shown.length === 0) return
      const shownSet = new Set(shown)
      const toPersist = shown[0]?.role !== 'document' && originDocument
        ? [{ role: 'document' as const, ...originDocument }, ...shown]
        : shown
      const items = toPersist.map((message) => {
        const id = crypto.randomUUID()
        if (shownSet.has(message)) entryMsgByIdRef.current.set(id, message)
        return { id, entry: chatEntry(message) }
      })
      keepEntries(items)
    },
    [keepEntries],
  )
  // An instruction (or answered question) is shown where it is said, in the conversation's order (a turn to this
  // document first), and kept in that order in one atomic batch with its document marker; set up below.
  const said = useRef<(id: string) => { targetDoc: { sourceDocumentId: string; name: string } | null; documentMsg: ChatMsg | null }>(
    () => ({ targetDoc: null, documentMsg: null }),
  )
  const instructions = useSchemaInstructions({
    onAdd: ({ id, text, answer }) => {
      setAskError(null)
      const { targetDoc, documentMsg } = said.current(id)
      const instructionEntry: { id: string; entry: ProjectChatEntry } = {
        id,
        entry: { kind: 'instruction', text: clamp(text), ...(answer === undefined ? {} : { answer: clamp(answer) }) },
      }
      if (targetDoc) {
        const docId = crypto.randomUUID()
        if (documentMsg) entryMsgByIdRef.current.set(docId, documentMsg)
        keepEntries([
          { id: docId, entry: { kind: 'document', sourceDocumentId: targetDoc.sourceDocumentId, name: sliceUtf16Safe(targetDoc.name, 500) } },
          instructionEntry,
        ])
      } else {
        keepEntries([instructionEntry])
      }
    },
    onRemove: (id) => {
      if (silentlyDroppedIdsRef.current.delete(id)) return
      removeEntry(id)
    },
  })
  useEffect(() => {
    removeInstructionRef.current = instructions.remove
  }, [instructions.remove])
  // The document what is said next is about: a turn to another one is shown, and kept, before it.
  const documentRef = useRef(scope && { sourceDocumentId: scope.sourceDocumentId, name: scope.name })
  const sourceRepresentationRef = useRef(sourceRepresentationId ?? null)
  const pendingInstructionDocumentRef = useRef<typeof documentRef.current | undefined>(undefined)
  useIsomorphicLayoutEffect(() => {
    documentRef.current = scope && { sourceDocumentId: scope.sourceDocumentId, name: scope.name }
    sourceRepresentationRef.current = sourceRepresentationId ?? null
  })
  const shownDocument = useRef<string | null>(null)
  useEffect(() => {
    syncShownDocumentRef.current = (docId) => {
      shownDocument.current = docId
    }
  }, [])
  const show = useCallback(
    (said: readonly ChatMsg[], targetDocument: typeof documentRef.current = documentRef.current): ChatMsg[] => {
      if (targetDocument) {
        for (const msg of said) {
          if (msg.role !== 'document') entryDocByMsgRef.current.set(msg, targetDocument)
        }
      }
      const turn: ChatMsg[] = targetDocument && shownDocument.current !== targetDocument.sourceDocumentId
        ? [{ role: 'document', ...targetDocument }]
        : []
      if (targetDocument) shownDocument.current = targetDocument.sourceDocumentId
      const shown = [...turn, ...said]
      setMessages((current) => [...current, ...shown])
      return shown
    },
    [],
  )
  useEffect(() => {
    said.current = (id) => {
      const targetDoc = pendingInstructionDocumentRef.current !== undefined
        ? pendingInstructionDocumentRef.current
        : documentRef.current
      const shownTurns = show([{ role: 'instruction', id }], targetDoc)
      const documentMsg = shownTurns[0]?.role === 'document' ? shownTurns[0] : null
      return { targetDoc, documentMsg }
    }
  })
  // The stored conversation, once read, goes ahead of anything said meanwhile.
  const restoreInstructions = instructions.restore
  const restored = useRef(false)
  useEffect(() => {
    if (!log.loaded || restored.current) return
    restored.current = true
    const stored = log.loaded
    restoreInstructions(stored.flatMap(({ id, entry }) => entry.kind === 'instruction'
      ? [{ id, text: entry.text, ...(entry.answer === undefined ? {} : { answer: entry.answer }) }] : []))
    const earlier = stored.flatMap(({ id, entry }): ChatMsg[] => {
      switch (entry.kind) {
        case 'instruction': return [{ role: 'instruction', id }]
        case 'message': return [{ role: entry.role, text: entry.text }]
        case 'step': return [{ role: 'step', title: entry.title, choice: entry.choice }]
        case 'document': return [{ role: 'document', sourceDocumentId: entry.sourceDocumentId, name: entry.name }]
        default: return []
      }
    })
    const lastTurn = earlier.findLast((message) => message.role === 'document')
    if (shownDocument.current === null && lastTurn?.role === 'document') shownDocument.current = lastTurn.sourceDocumentId
    setMessages((current) => [...earlier, ...current])
  }, [log.loaded, restoreInstructions])
  const [drawerOpen, setDrawerOpen] = useState<boolean | null>(null)
  const [revealed, setRevealed] = useState<{ seq: number; ids: ReadonlySet<string> }>(() => ({ seq: 0, ids: new Set() }))
  const reveal = useCallback((ids: ReadonlySet<string>) => setRevealed((current) => ({ seq: current.seq + 1, ids })), [])
  // Each request its own number, so a new one is a new step (its ticks start afresh).
  const [extractRequest, setExtractRequest] = useState<number | null>(null)
  const extractRequests = useRef(0)
  const [heard, setHeard] = useState<HeardRequest | null>(null)
  const hear = useCallback((
    action: HeardRequest['action'],
    offer: ChatOffer | null | undefined,
    said?: HeardRequest['said'],
    generateToken?: string,
    extractToken?: string,
  ) =>
    setHeard({
      action,
      offer: offer ?? null,
      ...(said ? { said } : {}),
      ...(generateToken ? { generateToken } : {}),
      ...(extractToken ? { extractToken } : {}),
    }), [])
  const clearHeard = useCallback(() => setHeard(null), [])
  const appendMessage = useCallback(
    (message: string, targetDocument?: CorrectionDocument | null) => {
      const resolvedDocument = targetDocument === undefined ? documentRef.current : targetDocument
      keep(show([{ role: 'assistant', text: message }], resolvedDocument), resolvedDocument)
    },
    [keep, show],
  )
  const appendStep = useCallback(
    (title: string, choice: string) => {
      const resolvedDocument = documentRef.current
      keep(show([{ role: 'step', title, choice }], resolvedDocument), resolvedDocument)
    },
    [keep, show],
  )
  const proposalReview = useSchemaProposalReview(schema, appendMessage, transport?.modelOperations?.remove)
  const { pending, reset: resetProposal } = proposalReview
  const resetInstructions = instructions.reset
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  /** The running edit's operation ID: Stop cancels it on the server (Task 6) and Discard names it (Task 7). */
  const editOperationRef = useRef<string | null>(null)
  const [asking, setAsking] = useState<string | null>(null)
  const askAbortRef = useRef<AbortController | null>(null)
  /** The running question's operation ID: Stop cancels it on the server, not only the wait for it. */
  const askOperationRef = useRef<string | null>(null)
  useEffect(() => () => {
    abortRef.current?.abort()
    abortRef.current = null
    askAbortRef.current?.abort()
    askAbortRef.current = null
  }, [])
  // What a reloaded page found (spec, *What the schema panel does on load*): running operations to show and poll, a
  // finished generation to save onto its base, an unreviewed proposal to reopen.
  const recovery = useModelOperationRecovery({
    schema,
    enabled: !transport || Boolean(transport.modelOperations && !transport.disableRecovery),
    transport: transport?.modelOperations,
    proposalReview,
    busy: loading || pending !== null,
    appendMessage,
    onReopened: (proposal) => {
      // A reopened proposal is reviewed in the conversation, as one that has just arrived.
      setDrawerOpen(true)
      reveal(schemaAncestorIds(proposal.reviewNodes, new Set(proposal.changes.map(({ id }) => id))))
    },
  })

  const [rerunOrigin, setRerunOrigin] = useState<{
    workflowId: string | null
    direct: boolean
    sourceDocumentId: string | null
    sourceRepresentationId: string | null
  } | null>(null)
  const pendingSentRef = useRef<{ sent: ChatMsg; shown: ChatMsg[]; prevShownDocument: string | null } | null>(null)

  const reset = useCallback(
    (clearConversation = false) => {
      abortRef.current?.abort()
      abortRef.current = null
      editOperationRef.current = null
      const abandoned = pendingSentRef.current
      pendingSentRef.current = null
      if (!clearConversation && abandoned) {
        const dropped = new Set<ChatMsg>(abandoned.shown)
        if (abandoned.shown.some((message) => message.role === 'document')) {
          shownDocument.current = abandoned.prevShownDocument
        }
        setMessages((current) => current.filter((message) => !dropped.has(message)))
      }
      setLoading(false)
      resetProposal()
      setRerunOrigin(null)
      setExtractRequest(null)
      setHeard(null)
      setInput('')
      if (clearConversation) {
        resetInstructions()
        entryMsgByIdRef.current.clear()
        repairedDocMarkersRef.current.clear()
        setMessages([])
        setDrawerOpen(null)
      }
    },
    [resetInstructions, resetProposal],
  )
  const { whileClearing } = recovery
  const clearConversation = useCallback(() => whileClearing(async () => {
    await clearLog()
    askAbortRef.current?.abort()
    askAbortRef.current = null
    setAsking(null)
    setAskError(null)
    reset(true)
    // A stored chat still on its way is not brought back; what is said next names its document again.
    restored.current = true
    shownDocument.current = null
    entryMsgByIdRef.current.clear()
    repairedDocMarkersRef.current.clear()
  }), [clearLog, reset, whileClearing])
  // A wholesale replacement of the draft ends any request and proposal made on the one it replaced.
  const replacementVersion = useSyncExternalStore(schema.subscribe, () => schema.snapshot().replacementVersion)
  const observedReplacementVersion = useRef(replacementVersion)
  useEffect(() => {
    if (observedReplacementVersion.current === replacementVersion) return
    observedReplacementVersion.current = replacementVersion
    reset()
  }, [reset, replacementVersion])

  // A template change the chat decided on for a request to change results (ADR 0037): its proposal's workflow, whose
  // step offers to run the extraction once it is applied.

  /** `direct`: a template change the chat decided on, said as the assistant's and proposed as it is, with the
   *  conversation the request to change results was sent with. */
  async function send(
    text: string,
    offer?: ChatOffer | null,
    direct?: { history: ChatHistory; editToken?: string },
    where?: ChatWhere | null,
    correctionTarget?: CorrectionTarget | null,
  ) {
    const userMsg = text.trim()
    if (!userMsg || loading || pending) return
    if (!direct && userMsg.length > maxMessageLength) return
    const capturedTargets = transportRef.current?.captureTargets?.()
    setDrawerOpen(true)
    const originalDocument = documentRef.current
    const originalSourceRepresentationId = sourceRepresentationRef.current
    const originalSourceDocumentId = originalDocument?.sourceDocumentId ?? null
    const originalCorrectionTarget = correctionTarget
    const originalView = where?.view ?? null
    const documentChanged = () =>
      (originalSourceRepresentationId !== null && sourceRepresentationRef.current !== originalSourceRepresentationId)
      || (originalSourceDocumentId !== null && documentRef.current?.sourceDocumentId !== originalSourceDocumentId)
    const sent: ChatMsg = direct ? { role: 'assistant', text: `${TEMPLATE_CHANGE_INTRO}${userMsg}` } : { role: 'user', text: userMsg }
    const prevShownDocument = shownDocument.current
    const shown = show([sent], originalDocument)
    const pendingEntry = { sent, shown, prevShownDocument }
    pendingSentRef.current = pendingEntry
    // The conversation before the message as the model reads it, in chronological order with document turns (ADR 0028).
    const history = direct ? direct.history : boundedHistory(buildChatHistory([...messages, ...shown.slice(0, -1)], instructions.items))
    // Kept once it is answered, ahead of its answer; a stopped or rejected message is never kept.
    let kept = false
    const keepSent = () => {
      if (pendingSentRef.current === pendingEntry) pendingSentRef.current = null
      if (!kept) { kept = true; keep(shown, originalDocument) }
    }
    const say = (message: string) => { keepSent(); keep(show([{ role: 'assistant', text: message }], originalDocument), originalDocument) }
    if (!direct) setInput('')
    setLoading(true)
    const controller = new AbortController()
    abortRef.current = controller
    // A new user action, a new ID (spec, *Client IDs*): Studio replays the same one if the POST is repeated.
    const operationId = crypto.randomUUID()
    editOperationRef.current = operationId

    const versionBeforeFlush = schema.snapshot().draftVersion
    try {
      const modelContext = await schema.requestModelEdit()
      // Pressing Stop while awaiting autosave MUST withdraw the message without persisting it (ADR 0028).
      if (controller.signal.aborted || abortRef.current !== controller) {
        throw new DOMException('Aborted', 'AbortError')
      }
      if (documentChanged()) {
        say('Switched to another document while the request was running. Send the request again on that document.')
        return
      }
      if (schema.snapshot().draftVersion !== versionBeforeFlush) {
        say('Template changed while the request was running. Send the request again.')
        return
      }
      const original = schema.snapshot().draft?.schemaNodes ?? EMPTY_NODES
      const originalRecordDescription = schema.snapshot().draft?.recordDescription
      const originalDraftVersion = schema.snapshot().draftVersion
      const originalSchemaRevisionId = modelContext.schemaRevisionId
      // The conversation goes with the message (the instructions before the first schema, then this chat), its latest
      // part where it is long.
      const activeTransport = transportRef.current
      const editToken = direct?.editToken
      const response = activeTransport
        ? await (capturedTargets !== undefined
            ? activeTransport.edit(
                modelContext,
                userMsg,
                controller.signal,
                operationId,
                history,
                offer ? offerText(offer.card) : null,
                !!direct,
                where ?? null,
                editToken,
                capturedTargets,
              )
            : editToken !== undefined
              ? activeTransport.edit(
                  modelContext,
                  userMsg,
                  controller.signal,
                  operationId,
                  history,
                  offer ? offerText(offer.card) : null,
                  !!direct,
                  where ?? null,
                  editToken,
                )
              : activeTransport.edit(
                  modelContext,
                  userMsg,
                  controller.signal,
                  operationId,
                  history,
                  offer ? offerText(offer.card) : null,
                  !!direct,
                  where ?? null,
                ))
        : await requestSchemaEdit(
            modelContext,
            userMsg,
            controller.signal,
            operationId,
            history,
            offer ? offerText(offer.card) : null,
            !!direct,
            where ?? null,
            ...((direct?.editToken ?? expectedModels) ? [direct?.editToken ?? expectedModels] : []),
          )
      const currentAfterResponse = schema.snapshot()
      if (
        currentAfterResponse.draftVersion !== originalDraftVersion ||
        currentAfterResponse.extractableSchemaRevisionId !==
          originalSchemaRevisionId
      ) {
        say('Template changed while the request was running. Send the request again.')
        return
      }
      if (response.status === 'answered') {
        say(response.answer)
      } else if (response.status === 'declined') {
        say(NO_ACTION_REPLY)
      } else if (response.status === 'requested') {
        if (documentChanged()) {
          say('Switched to another document while the request was running. Send the request again on that document.')
        } else if (response.action === 'extract') {
          // Studio, not the model, offers what may run: the step below asks which documents.
          say('Choose what to extract below.')
          setExtractRequest(extractRequests.current += 1)
        } else if (response.action === 'correct') {
          // The page proposes the changes to the result it shows; pin the snapshot, view, and Desktop destination token from when it was said (ADRs 0035, 0040).
          keepSent()
          hear('correct', offer, {
            message: userMsg,
            history,
            ...(originalCorrectionTarget !== undefined ? { target: originalCorrectionTarget } : {}),
            view: originalView,
            ...(response.correctionToken || expectedModels ? { correctionToken: response.correctionToken ?? expectedModels } : {}),
          })
        } else {
          // What the template made again should hold joins the instructions it is generated with.
          keepSent()
          if (response.focus) instructions.add(response.focus)
          hear(response.action, offer, undefined, response.generateToken ?? expectedModels, response.extractToken)
        }
      } else if (response.status === 'refused' || response.status === 'failed') {
        say(`${response.status === 'refused' ? 'Request refused' : 'Request failed'}: ${response.message}`)
      } else {
        const proposal = deriveSchemaProposal(original, response, originalRecordDescription)
        if (proposal.changes.length === 0 && proposal.issues.length === 0 && !proposal.recordDescription) {
          say(direct ? TEMPLATE_CHANGE_NONE_REPLY : 'That leaves the template as it is: every field already fits it. To extract values, say so, or choose the step below.')
        } else {
          keepSent()
          const workflowId = activeTransport && !activeTransport.modelOperations ? null : `edit:${operationId}`
          proposalReview.start(
            proposal,
            original,
            originalDraftVersion,
            originalSchemaRevisionId,
            workflowId,
          )
          setRerunOrigin(
            direct
              ? {
                  workflowId,
                  direct: workflowId === null,
                  sourceDocumentId: originalSourceDocumentId,
                  sourceRepresentationId: originalSourceRepresentationId,
                }
              : null,
          )
          // A pending proposal keeps the drawer open with its Apply / Discard bar, even if it was collapsed meanwhile.
          setDrawerOpen(true)
          reveal(schemaAncestorIds(proposal.reviewNodes, new Set(proposal.changes.map(({ id }) => id))))
        }
      }
    } catch (err) {
      if (abortRef.current !== controller) return
      if (
        controller.signal.aborted ||
        (typeof err === 'object' &&
          err !== null &&
          'name' in err &&
          err.name === 'AbortError')
      ) {
        // Stopped by the researcher: the message is taken back to edit and send again (a template change the chat
        // proposed is dropped). A turn to this document stays.
        setMessages((current) => current.filter((message) => message !== sent))
        keep(shown.filter((message) => message !== sent))
        if (!direct) setInput(userMsg)
      } else if (isRejectedSecretError(err)) {
        // Never persist a rejected secret into projectChat or retain it in transcript history.
        const shownSet = new Set<ChatMsg>(shown)
        if (shown.some((message) => message.role === 'document')) {
          shownDocument.current = prevShownDocument
        }
        const errorMessage = err instanceof Error
          ? err.message
          : typeof err === 'string' && err
            ? err
            : 'Request failed'
        setMessages((current) => [
          ...current.filter((message) => !shownSet.has(message)),
          { role: 'assistant', text: `Error: ${errorMessage}` },
        ])
      } else {
        // ADR 0028: ordinary failed messages stay in the conversation above the error for retry.
        const errorMessage = err instanceof Error
          ? err.message
          : typeof err === 'string' && err
            ? err
            : 'Request failed'
        say(`Error: ${errorMessage}`)
      }
    } finally {
      if (pendingSentRef.current === pendingEntry) {
        pendingSentRef.current = null
      }
      if (abortRef.current === controller) {
        abortRef.current = null
        editOperationRef.current = null
        setLoading(false)
      }
    }
  }

  function cancel() {
    // A user's Stop: cancel the proposal on the server, then stop waiting. The unmount cleanup only aborts.
    const operationId = editOperationRef.current
    if (operationId) {
      const stopRequest = transportRef.current
        ? transportRef.current.cancelOperation(operationId)
        : deleteModelOperation(`edit:${operationId}`, { stopOnly: true })
      void stopRequest.catch(() =>
        appendMessage('The request could not be stopped on the server; it may still be running and will show as an earlier request after a reload.'),
      )
    }
    abortRef.current?.abort()
  }

  function stopAsking() {
    // The reply is not waited for, so nothing is recorded: the message returns ahead of anything typed since.
    if (asking === null) return
    const operationId = askOperationRef.current
    askOperationRef.current = null
    // Already answered, or gone: there is nothing left to stop.
    if (operationId) {
      const stopRequest = transportRef.current
        ? transportRef.current.cancelOperation(operationId)
        : deleteModelOperation(`chat:${operationId}`)
      void stopRequest.catch(() => {})
    }
    askAbortRef.current?.abort()
    askAbortRef.current = null
    setAsking(null)
    const typed = instructions.draft.trim()
    instructions.setDraft(typed ? `${asking}\n${typed}` : asking)
  }

  const instructionDraftRef = useRef(instructions.draft)
  useEffect(() => {
    instructionDraftRef.current = instructions.draft
  })

  // A message before the first schema asks the model what it is: a question is answered from the document, a message
  // that only declines is answered with NO_ACTION_REPLY, a request to change results is told there are none yet, any
  // other request (to generate or extract, or a "yes" to the step beside it) is the page's to carry out, and anything
  // else is kept as an instruction for generation. Without a source to read it is kept as one directly.
  async function ask(message?: string, offer?: ChatOffer | null) {
    const fromDraft = message === undefined
    const text = (message ?? instructions.draft).trim()
    const projectContextId = schema.operationScope()?.projectContextId
    if (!text || asking !== null || text.length > maxMessageLength) return
    if (fromDraft) {
      instructionDraftRef.current = ''
      instructions.setDraft('')
    }
    if (!projectContextId || !sourceRepresentationId) {
      instructions.add(text)
      return
    }
    const controller = new AbortController()
    askAbortRef.current = controller
    const capturedTargets = transportRef.current?.captureTargets?.()
    const originalDocument = documentRef.current
    const originalSourceRepresentationId = sourceRepresentationRef.current
    const originalSourceDocumentId = originalDocument?.sourceDocumentId ?? null
    const askTurn: ChatMsg[] =
      originalDocument && shownDocument.current !== originalDocument.sourceDocumentId
        ? [{ role: 'document', ...originalDocument }]
        : []
    const askHistory = boundedHistory(buildChatHistory([...messages, ...askTurn], instructions.items))
    setAskError(null)
    setAsking(text)
    const operationId = crypto.randomUUID()
    askOperationRef.current = operationId
    try {
      const activeTransport = transportRef.current
      const reply = activeTransport
        ? await (capturedTargets !== undefined
            ? activeTransport.chat(
                { projectContextId, sourceRepresentationRevisionId: sourceRepresentationId },
                text,
                controller.signal,
                operationId,
                askHistory,
                offer ? offerText(offer.card) : null,
                capturedTargets,
              )
            : activeTransport.chat(
                { projectContextId, sourceRepresentationRevisionId: sourceRepresentationId },
                text,
                controller.signal,
                operationId,
                askHistory,
                offer ? offerText(offer.card) : null,
              ))
        : await requestSchemaChat(
            { projectContextId, sourceRepresentationRevisionId: sourceRepresentationId },
            text,
            controller.signal,
            operationId,
            askHistory,
            offer ? offerText(offer.card) : null,
            ...(expectedModels ? [expectedModels] : []),
          )
      if (askAbortRef.current !== controller) return
      const askDocumentChanged =
        (originalSourceRepresentationId !== null && sourceRepresentationRef.current !== originalSourceRepresentationId)
        || (originalSourceDocumentId !== null && documentRef.current?.sourceDocumentId !== originalSourceDocumentId)
      // Only a no: shown with the reply, never kept for generation.
      if (reply.kind === 'none') keep(show([{ role: 'user', text }, { role: 'assistant', text: NO_ACTION_REPLY }], originalDocument), originalDocument)
      // Before the first template there are no results to change: said, and nothing else.
      else if (reply.kind === 'requested' && reply.action === 'correct')
        keep(show([{ role: 'user', text }, { role: 'assistant', text: NO_TEMPLATE_RESULTS_REPLY }], originalDocument), originalDocument)
      // A request is the page's: there is nothing to extract with yet, so that one leads to generating the template.
      else if (reply.kind === 'requested') {
        if (askDocumentChanged) {
          keep(show([{ role: 'user', text }, { role: 'assistant', text: 'Switched to another document while the request was running. Send the request again on that document.' }], originalDocument), originalDocument)
        } else {
          keep(show(reply.action === 'extract' ? [{ role: 'user', text }, { role: 'assistant', text: NO_TEMPLATE_REPLY }] : [{ role: 'user', text }], originalDocument), originalDocument)
          if (reply.focus) {
            pendingInstructionDocumentRef.current = originalDocument
            try { instructions.add(reply.focus) } finally { pendingInstructionDocumentRef.current = undefined }
          }
          hear(reply.action === 'extract' ? 'generate' : reply.action, offer, undefined, reply.generateToken ?? expectedModels, reply.extractToken)
        }
      }
      else {
        pendingInstructionDocumentRef.current = originalDocument
        try {
          instructions.add(text, reply.kind === 'answer' ? reply.answer : undefined)
        } finally {
          pendingInstructionDocumentRef.current = undefined
        }
      }
    } catch (err) {
      if (askAbortRef.current !== controller) return
      if (
        controller.signal.aborted ||
        (typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError')
      ) {
        // Stopped by the researcher: prepend back to draft without losing newer input, and persist nothing.
        const typed = instructionDraftRef.current.trim()
        const restored = typed ? `${text}\n${typed}` : text
        instructionDraftRef.current = restored
        instructions.setDraft(restored)
        return
      }
      const errorMessage = err instanceof Error
        ? err.message
        : typeof err === 'string' && err
          ? err
          : 'Request failed'
      if (isRejectedSecretError(err)) {
        // Never persist or restore a message rejected for containing a secret.
        setAskError(`Could not send the message: ${errorMessage}`)
      } else {
        // ADR 0028: retain ordinary failed pre-template messages in transcript & projectChat without overwriting newer composer input.
        keep(show([{ role: 'user', text }, { role: 'assistant', text: `Error: ${errorMessage}` }], originalDocument), originalDocument)
        setAskError(null)
      }
    } finally {
      if (askAbortRef.current === controller) {
        askAbortRef.current = null
        askOperationRef.current = null
        setAsking(null)
      }
    }
  }

  const currentSourceDocumentId = scope?.sourceDocumentId ?? null
  const currentSourceRepresentationId = sourceRepresentationId ?? null
  const rerunMatchesDocument = rerunOrigin !== null
    && (rerunOrigin.sourceDocumentId === null || rerunOrigin.sourceDocumentId === currentSourceDocumentId)
    && (rerunOrigin.sourceRepresentationId === null || rerunOrigin.sourceRepresentationId === currentSourceRepresentationId)
  const proposalReruns = pending !== null
    && rerunMatchesDocument
    && ((pending.workflowId !== null && pending.workflowId === rerunOrigin.workflowId)
      || (pending.workflowId === null && rerunOrigin.direct))

  return {
    instructions,
    messages,
    input,
    setInput,
    loading,
    asking,
    askError,
    proposalReview,
    recovery,
    unsaved: log.unsaved,
    flush: log.flush,
    hasPending: log.hasPending,
    clearConversation,
    drawerOpen,
    setDrawerOpen,
    revealed,
    send: (text: string, offer?: ChatOffer | null, where?: ChatWhere | null, correctionTarget?: CorrectionTarget | null) =>
      send(text, offer, undefined, where, correctionTarget),
    proposeTemplateChange: (instruction, history, editToken) => send(instruction, null, { history, ...(editToken !== undefined ? { editToken } : {}) }),
    proposalReruns,
    ask,
    stopAsking,
    cancel,
    // A refused or stale Apply keeps the drawer open: its explanation, and a refused proposal's review, stay in view.
    apply: () => {
      const applied = proposalReview.apply()
      if (applied) { setDrawerOpen(false); setRerunOrigin(null) }
      return applied
    },
    discard: () => { proposalReview.discard(); setDrawerOpen(false); setRerunOrigin(null) },
    appendMessage,
    appendStep,
    extractRequest,
    clearExtractRequest: () => setExtractRequest(null),
    heard,
    clearHeard,
    reset,
  }
}
