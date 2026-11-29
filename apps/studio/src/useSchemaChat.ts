import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { SchemaNode } from 'extraction/schema'
import { deleteModelOperation, requestSchemaChat, requestSchemaEdit } from './api'
import type { ChatHistory, ChatWhere } from '../shared/schemaChat.contract'
import { offerText, type ChatOffer } from './chatGuide'
import type { SchemaEditorController } from './currentSchemaRevision'
import { deriveSchemaProposal } from '../shared/schemaChanges'
import { useSchemaInstructions, type SchemaInstructions } from './useSchemaInstructions'
import { useSchemaProposalReview, type SchemaProposalReview } from './useSchemaProposalReview'
import { useModelOperationRecovery } from './useModelOperationRecovery'
import { schemaAncestorIds } from './schemaEditorTree'
import { boundedHistory, useProjectChatLog } from './projectChat'
import { PROJECT_CHAT_TEXT_LIMIT, type ProjectChatEntry } from '../shared/projectChat.contract'

const EMPTY_NODES: SchemaNode[] = []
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
  said?: { message: string; history: ChatHistory }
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
type ChatRequest = { controller: AbortController; operationId: string }
type EditRequest = ChatRequest & { restoreMessage: () => void }
type EditPhase =
  | { phase: 'idle' }
  | { phase: 'preparing' | 'requesting' | 'stopping-preparation'; request: EditRequest }
type QuestionPhase =
  | { phase: 'idle' }
  | { phase: 'failed'; message: string }
  | { phase: 'requesting'; text: string; request: ChatRequest }

export type ChatScope = { projectContextId: string; sourceDocumentId: string; name: string }

const clamp = (text: string) => text.slice(0, PROJECT_CHAT_TEXT_LIMIT)
function chatEntry(message: ChatMsg): ProjectChatEntry {
  switch (message.role) {
    case 'step': return { kind: 'step', title: message.title.slice(0, 500), choice: message.choice.slice(0, 500) }
    case 'document': return { kind: 'document', sourceDocumentId: message.sourceDocumentId, name: message.name.slice(0, 500) }
    case 'instruction': throw new Error('An instruction is kept by its own entry.')
    default: return { kind: 'message', role: message.role, text: clamp(message.text) }
  }
}
/** What the model reads of the conversation: messages, and a note for each step answered and each document turned to,
 *  so a message can follow on from a choice made in a step. */
const historyOf = (messages: readonly ChatMsg[]): ChatHistory => messages.flatMap((message): ChatHistory =>
  message.role === 'instruction' ? []
    : message.role === 'step' ? [{ role: 'note', text: `The researcher chose “${message.choice}” at the step “${message.title}”.` }]
      : message.role === 'document' ? [{ role: 'note', text: `The researcher turned to the Source Document “${message.name}”.` }]
        : [message])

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
  readonly recovery: ReturnType<typeof useModelOperationRecovery>
  /** The researcher's open or collapse of the conversation; null keeps the host's default. */
  /** Some of the conversation could not be saved with the project yet. */
  readonly unsaved: boolean
  readonly drawerOpen: boolean | null
  setDrawerOpen(open: boolean | null): void
  /** Groups to expand so a proposal's changes show; `seq` changes with every request. */
  readonly revealed: { seq: number; ids: ReadonlySet<string> }
  /** Sends an edit request after the first schema: answered, a proposal to review, or a request for the page. `offer`
   *  is the step the chat shows beside it, which a "yes" agrees to; `where` is where it was said (ADR 0040). */
  send(text: string, offer?: ChatOffer | null, where?: ChatWhere | null): Promise<void>
  /** Proposes a template change the chat decided a request to change results needs (ADR 0037): said as the
   *  assistant's, sent with the conversation before it, and proposed as it is. Its proposal offers a run with it. */
  proposeTemplateChange(instruction: string, history: ChatHistory): Promise<void>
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
  appendMessage(message: string): void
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
}

/**
 * The schema chat's state, lifted out of the panel so a host can show the conversation beside any tab: the
 * instructions conversation before the first schema, the edit chat after it, its proposal review, and the recovery of
 * requests a reload left running.
 */
export function useSchemaChat({ schema, sourceRepresentationId, scope = null }: {
  schema: SchemaEditorController
  sourceRepresentationId?: string
  /** Kept with this Project Context, read back when the chat opens again; without it the chat lasts as long as the page. */
  scope?: ChatScope | null
}): SchemaChat {
  const log = useProjectChatLog(scope?.projectContextId ?? null)
  const { keep: keepEntries, remove: removeEntry, clear: clearLog } = log
  const keep = useCallback(
    (shown: readonly ChatMsg[]) => keepEntries(shown.map((message) => ({ id: crypto.randomUUID(), entry: chatEntry(message) }))),
    [keepEntries],
  )
  // An instruction (or answered question) is shown where it is said, in the conversation's order (a turn to this
  // document first), and kept in that order; the conversation is set up below.
  const said = useRef<(id: string) => void>(() => {})
  const instructions = useSchemaInstructions({
    onAdd: ({ id, text, answer }) => {
      said.current(id)
      keepEntries([{ id, entry: { kind: 'instruction', text: clamp(text), ...(answer === undefined ? {} : { answer: clamp(answer) }) } }])
    },
    onRemove: removeEntry,
  })
  const [messages, setMessages] = useState<ChatMsg[]>([])
  // The document what is said next is about: a turn to another one is shown, and kept, before it.
  const documentRef = useRef(scope && { sourceDocumentId: scope.sourceDocumentId, name: scope.name })
  useEffect(() => { documentRef.current = scope && { sourceDocumentId: scope.sourceDocumentId, name: scope.name } })
  const shownDocument = useRef<string | null>(null)
  const show = useCallback((said: readonly ChatMsg[]): ChatMsg[] => {
    const document = documentRef.current
    const turn: ChatMsg[] = document && shownDocument.current !== document.sourceDocumentId ? [{ role: 'document', ...document }] : []
    if (document) shownDocument.current = document.sourceDocumentId
    const shown = [...turn, ...said]
    setMessages((current) => [...current, ...shown])
    return shown
  }, [])
  useEffect(() => {
    said.current = (id) => keep(show([{ role: 'instruction', id }]).filter((message) => message.role !== 'instruction'))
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
  const hear = useCallback((action: HeardRequest['action'], offer: ChatOffer | null | undefined, said?: HeardRequest['said']) =>
    setHeard({ action, offer: offer ?? null, ...(said ? { said } : {}) }), [])
  const clearHeard = useCallback(() => setHeard(null), [])
  const appendMessage = useCallback(
    (message: string) => keep(show([{ role: 'assistant', text: message }])),
    [keep, show],
  )
  const appendStep = useCallback(
    (title: string, choice: string) => keep(show([{ role: 'step', title, choice }])),
    [keep, show],
  )
  const proposalReview = useSchemaProposalReview(schema, appendMessage)
  const { pending, reset: resetProposal } = proposalReview
  const resetInstructions = instructions.reset
  const [input, setInput] = useState('')
  const [edit, setEditState] = useState<EditPhase>({ phase: 'idle' })
  const editRef = useRef(edit)
  const setEdit = useCallback((next: EditPhase) => {
    editRef.current = next
    setEditState(next)
  }, [])
  const loading = edit.phase !== 'idle'
  const [question, setQuestionState] = useState<QuestionPhase>({ phase: 'idle' })
  const questionRef = useRef(question)
  const setQuestion = useCallback((next: QuestionPhase) => {
    questionRef.current = next
    setQuestionState(next)
  }, [])
  useEffect(() => () => {
    const edit = editRef.current
    const question = questionRef.current
    editRef.current = { phase: 'idle' }
    questionRef.current = { phase: 'idle' }
    if (edit.phase !== 'idle') edit.request.controller.abort()
    if (question.phase === 'requesting') question.request.controller.abort()
  }, [])
  // What a reloaded page found (spec, *What the schema panel does on load*): running operations to show and poll, a
  // finished generation to save onto its base, an unreviewed proposal to reopen.
  const recovery = useModelOperationRecovery({
    schema,
    proposalReview,
    busy: loading || pending !== null,
    appendMessage,
    onReopened: (proposal) => {
      // A reopened proposal is reviewed in the conversation, as one that has just arrived.
      setDrawerOpen(true)
      reveal(schemaAncestorIds(proposal.reviewNodes, new Set(proposal.changes.map(({ id }) => id))))
    },
  })

  const reset = useCallback(
    (clearConversation = false) => {
      const edit = editRef.current
      setEdit({ phase: 'idle' })
      if (edit.phase !== 'idle') edit.request.controller.abort()
      resetProposal()
      setExtractRequest(null)
      setHeard(null)
      setInput('')
      if (clearConversation) {
        resetInstructions()
        setMessages([])
        setDrawerOpen(null)
      }
    },
    [resetInstructions, resetProposal, setEdit],
  )
  const clearConversation = useCallback(async () => {
    await clearLog()
    const question = questionRef.current
    setQuestion({ phase: 'idle' })
    if (question.phase === 'requesting') question.request.controller.abort()
    reset(true)
    // A stored chat still on its way is not brought back; what is said next names its document again.
    restored.current = true
    shownDocument.current = null
  }, [clearLog, reset, setQuestion])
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
  const [rerunWorkflow, setRerunWorkflow] = useState<string | null>(null)

  /** `direct`: a template change the chat decided on, said as the assistant's and proposed as it is, with the
   *  conversation the request to change results was sent with. */
  async function send(text: string, offer?: ChatOffer | null, direct?: { history: ChatHistory }, where?: ChatWhere | null) {
    if (!text.trim() || editRef.current.phase !== 'idle' || pending) return
    setDrawerOpen(true)
    const userMsg = text.trim()
    const sent: ChatMsg = direct ? { role: 'assistant', text: `${TEMPLATE_CHANGE_INTRO}${userMsg}` } : { role: 'user', text: userMsg }
    const shown = show([sent])
    // The conversation before the message as the model reads it, a turn to this document last.
    const history = direct ? direct.history : boundedHistory([...instructions.history, ...historyOf([...messages, ...shown.slice(0, -1)])])
    // Kept once it is answered (or fails), ahead of its answer; a message taken back with Stop is never kept.
    let kept = false
    const keepSent = () => { if (!kept) { kept = true; keep(shown) } }
    const say = (message: string) => { keepSent(); appendMessage(message) }
    if (!direct) setInput('')
    const request: EditRequest = {
      controller: new AbortController(),
      // A new user action, a new ID (spec, *Client IDs*): Studio replays the same one if the POST is repeated.
      operationId: crypto.randomUUID(),
      restoreMessage() {
        setMessages((current) => current.filter((message) => message !== sent))
        keep(shown.filter((message) => message !== sent))
        if (!direct) setInput(userMsg)
      },
    }
    const { controller, operationId } = request
    const ownsRequest = () => {
      const edit = editRef.current
      return edit.phase !== 'idle' && edit.request === request
    }
    const current = () => ownsRequest() && editRef.current.phase !== 'stopping-preparation'
    setEdit({ phase: 'preparing', request })

    const versionBeforeFlush = schema.snapshot().draftVersion
    try {
      const modelContext = await schema.requestModelEdit()
      if (!current()) return
      if (schema.snapshot().draftVersion !== versionBeforeFlush) {
        say('Template changed while the request was running. Send the request again.')
        return
      }
      const original = schema.snapshot().draft?.schemaNodes ?? EMPTY_NODES
      const originalDraftVersion = schema.snapshot().draftVersion
      const originalSchemaRevisionId = modelContext.schemaRevisionId
      // The conversation goes with the message (the instructions before the first schema, then this chat), its latest
      // part where it is long.
      setEdit({ phase: 'requesting', request })
      const response = await requestSchemaEdit(
        modelContext,
        userMsg,
        controller.signal,
        operationId,
        history,
        offer ? offerText(offer.card) : null,
        !!direct,
        where ?? null,
      )
      if (!current()) return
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
        if (response.action === 'extract') {
          // Studio, not the model, offers what may run: the step below asks which documents.
          say('Choose what to extract below.')
          setExtractRequest(extractRequests.current += 1)
        } else if (response.action === 'correct') {
          // The page proposes the changes to the result it shows; the message goes with the conversation before it.
          keepSent()
          hear('correct', offer, { message: userMsg, history })
        } else {
          // What the template made again should hold joins the instructions it is generated with.
          keepSent()
          if (response.focus) instructions.add(response.focus)
          hear(response.action, offer)
        }
      } else if (response.status === 'refused' || response.status === 'failed') {
        say(`${response.status === 'refused' ? 'Request refused' : 'Request failed'}: ${response.message}`)
      } else {
        const proposal = deriveSchemaProposal(original, response)
        if (proposal.changes.length === 0 && proposal.issues.length === 0) {
          say(direct ? TEMPLATE_CHANGE_NONE_REPLY : 'That leaves the template as it is: every field already fits it. To extract values, say so, or choose the step below.')
        } else {
          keepSent()
          proposalReview.start(
            proposal,
            original,
            originalDraftVersion,
            originalSchemaRevisionId,
            `edit:${operationId}`,
          )
          setRerunWorkflow(direct ? `edit:${operationId}` : null)
          // A pending proposal keeps the drawer open with its Apply / Discard bar, even if it was collapsed meanwhile.
          setDrawerOpen(true)
          reveal(schemaAncestorIds(proposal.reviewNodes, new Set(proposal.changes.map(({ id }) => id))))
        }
      }
    } catch (error) {
      if (current()) say(`Error: ${error instanceof Error ? error.message : 'Request failed'}`)
    } finally {
      if (ownsRequest()) setEdit({ phase: 'idle' })
    }
  }

  function cancel() {
    const edit = editRef.current
    if (edit.phase === 'idle' || edit.phase === 'stopping-preparation') return
    const { operationId, controller, restoreMessage } = edit.request
    // Preparation may still be flushing an append. Keep its reservation until it settles.
    setEdit(edit.phase === 'preparing' ? { phase: 'stopping-preparation', request: edit.request } : { phase: 'idle' })
    if (edit.phase === 'requesting')
      void deleteModelOperation(`edit:${operationId}`).catch(() =>
        appendMessage('The request could not be stopped on the server; it may still be running and will show as an earlier request after a reload.'),
      )
    controller.abort()
    restoreMessage()
  }

  function stopAsking() {
    // Nothing was recorded: the message returns ahead of anything typed since.
    const question = questionRef.current
    if (question.phase !== 'requesting') return
    setQuestion({ phase: 'idle' })
    void deleteModelOperation(`chat:${question.request.operationId}`).catch(() => {})
    question.request.controller.abort()
    const typed = instructions.draft.trim()
    instructions.setDraft(typed ? `${question.text}\n${typed}` : question.text)
  }

  // A message before the first schema asks the model what it is: a question is answered from the document, a message
  // that only declines is answered with NO_ACTION_REPLY, a request to change results is told there are none yet, any
  // other request (to generate or extract, or a "yes" to the step beside it) is the page's to carry out, and anything
  // else is kept as an instruction for generation. Without a source to read it is kept as one directly.
  async function ask(message?: string, offer?: ChatOffer | null) {
    const fromDraft = message === undefined
    const text = (message ?? instructions.draft).trim()
    const projectContextId = schema.operationScope()?.projectContextId
    const before = questionRef.current
    if (!text || before.phase === 'requesting') return
    if (fromDraft) instructions.setDraft('')
    if (!projectContextId || !sourceRepresentationId) {
      instructions.add(text)
      return
    }
    const request = { controller: new AbortController(), operationId: crypto.randomUUID() }
    const operation: QuestionPhase = { phase: 'requesting', text, request }
    setQuestion(operation)
    try {
      const reply = await requestSchemaChat(
        { projectContextId, sourceRepresentationRevisionId: sourceRepresentationId },
        text,
        request.controller.signal,
        request.operationId,
        boundedHistory(instructions.history),
        offer ? offerText(offer.card) : null,
      )
      if (questionRef.current !== operation) return
      // Only a no: shown with the reply, never kept for generation.
      if (reply.kind === 'none') keep(show([{ role: 'user', text }, { role: 'assistant', text: NO_ACTION_REPLY }]))
      // Before the first template there are no results to change: said, and nothing else.
      else if (reply.kind === 'requested' && reply.action === 'correct')
        keep(show([{ role: 'user', text }, { role: 'assistant', text: NO_TEMPLATE_RESULTS_REPLY }]))
      // A request is the page's: there is nothing to extract with yet, so that one leads to generating the template.
      else if (reply.kind === 'requested') {
        keep(show(reply.action === 'extract' ? [{ role: 'user', text }, { role: 'assistant', text: NO_TEMPLATE_REPLY }] : [{ role: 'user', text }]))
        if (reply.focus) instructions.add(reply.focus)
        hear(reply.action === 'extract' ? 'generate' : reply.action, offer)
      }
      else instructions.add(text, reply.kind === 'answer' ? reply.answer : undefined)
    } catch (error) {
      if (questionRef.current !== operation) return
      instructions.setDraft(text)
      setQuestion({ phase: 'failed', message: `Could not send the message: ${error instanceof Error ? error.message : 'Request failed'}` })
    } finally {
      if (questionRef.current === operation) setQuestion({ phase: 'idle' })
    }
  }

  return {
    instructions,
    messages,
    input,
    setInput,
    loading,
    asking: question.phase === 'requesting' ? question.text : null,
    askError: question.phase === 'failed' ? question.message : null,
    proposalReview,
    recovery,
    unsaved: log.unsaved,
    clearConversation,
    drawerOpen,
    setDrawerOpen,
    revealed,
    send: (text: string, offer?: ChatOffer | null, where?: ChatWhere | null) => send(text, offer, undefined, where),
    proposeTemplateChange: (instruction, history) => send(instruction, null, { history }),
    proposalReruns: pending !== null && pending.workflowId !== null && pending.workflowId === rerunWorkflow,
    ask,
    stopAsking,
    cancel,
    // A refused or stale Apply keeps the drawer open: its explanation, and a refused proposal's review, stay in view.
    apply: () => {
      const applied = proposalReview.apply()
      if (applied) setDrawerOpen(false)
      return applied
    },
    discard: () => { proposalReview.discard(); setDrawerOpen(false) },
    appendMessage,
    appendStep,
    extractRequest,
    clearExtractRequest: () => setExtractRequest(null),
    heard,
    clearHeard,
    reset,
  }
}
