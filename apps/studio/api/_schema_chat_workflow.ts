import { DBOS } from '@dbos-inc/dbos-sdk'
import type { SchemaSource } from 'db'
import type { WorkflowSteps } from 'extraction/workflow-steps'
import { persistenceUnavailable } from './_http.js'
import type { ModelCaller } from './_model_execution.js'
import { operationFailureOf, type OperationResult } from './_model_operation.js'
import { collectWindowAnswers } from './_schema_chat_core.js'
import { EXCERPT_THRESHOLD, schemaSourceWindows } from './_schema.js'
import type { answerFromWindow, answerSchemaChat, combineWindowAnswers, SchemaChatQuestion } from './_schema_chat.js'
import { modelStep, StepFailure } from './_schema_generation_workflow.js'
import type { ChatHistory, SchemaChatReply } from '../shared/schemaChat.contract.js'

export const ANSWER_SCHEMA_CHAT = 'answerSchemaChat'

/** IDs, the message and the temperature only: never the document, never a key (spec, *What DBOS history holds*). */
export type SchemaChatInput = Readonly<{
  operationId: string
  expectedModels?: string
  owner: string
  projectContextId: string
  sourceRepresentationRevisionId: string
  message: string
  /** The chat before the message, oldest first. */
  history: ChatHistory
  /** What the chat offered beside the message (ADR 0034); absent from runs started before it. */
  offer?: string | null
  temperature: number | null
}>
export type SchemaChatAnswered = { reply: SchemaChatReply }

/** How a question is answered across a long source's windows; the model calls of `_schema_chat`. */
export type WindowAnswerPorts = Readonly<{
  steps: WorkflowSteps
  answerWindow: typeof answerFromWindow
  combineAnswers: typeof combineWindowAnswers
}>
export type SchemaChatPorts = WindowAnswerPorts & Readonly<{
  readSource(sourceRepresentationRevisionId: string): Promise<SchemaSource | null>
  answer: typeof answerSchemaChat
}>

/** Whether a question answered from excerpts is answered again from every window: the source was excerpted. */
export const answeredFromExcerpts = (source: SchemaSource | null) => source !== null && source.markdown.length > EXCERPT_THRESHOLD

/**
 * A question over a long source: each window answered in its own step (`answerWindow:<n>`), then the answers combined
 * in one (`combineAnswers`). A failed step throws its `StepFailure`.
 */
export async function answerFromWindows(
  ports: WindowAnswerPorts,
  caller: ModelCaller,
  markdown: string,
  question: SchemaChatQuestion,
  temperature: number | null,
): Promise<string> {
  const call = temperature === null ? {} : { temperature }
  const windows = schemaSourceWindows(markdown)
  const answers = await collectWindowAnswers(windows, window =>
    modelStep(ports.steps, `answerWindow:${window.index}`, signal =>
      ports.answerWindow(caller, window, question, { ...call, signal })))
  return modelStep(ports.steps, 'combineAnswers', (signal) => ports.combineAnswers(caller, answers, question, { ...call, signal }))
}

/**
 * `answerSchemaChat(input)`: a chat message before the first schema. One step reads what it asks for and answers a
 * question (`answerIfQuestion`, its name from before the message was classified); a long source's question is answered
 * again across its windows. An instruction is the page's to keep for generation, a message that only declines (`none`)
 * the page's to answer, and a request (`requested`) the page's to carry out: nothing is saved here.
 */
export async function answerSchemaChatWorkflow(
  input: SchemaChatInput,
  ports: SchemaChatPorts,
): Promise<OperationResult<SchemaChatAnswered>> {
  let source: SchemaSource | null
  try {
    source = await ports.readSource(input.sourceRepresentationRevisionId)
  } catch (cause) {
    return { ok: false, ...operationFailureOf(persistenceUnavailable(cause, 'Project model context storage is unavailable.')) }
  }
  if (source === null) return { ok: false, status: 404, code: 'not_found', message: 'Project model context was not found.' }
  const caller = { researcherAccountId: input.owner, ...(input.expectedModels ? { expectedModels: input.expectedModels } : {}) }
  const question = { message: input.message, context: null, history: input.history }
  try {
    const answer = await modelStep(ports.steps, 'answerIfQuestion', (signal) =>
      ports.answer(caller, source, { message: input.message, history: input.history, offer: input.offer ?? null },
        { ...(input.temperature === null ? {} : { temperature: input.temperature }), signal }))
    if (answer === null) return { ok: true, reply: { kind: 'instruction' } }
    if (typeof answer !== 'string')
      return { ok: true, reply: answer.action === 'none' ? { kind: 'none' } : { kind: 'requested', action: answer.action, focus: answer.focus } }
    return {
      ok: true,
      reply: {
        kind: 'answer',
        answer: answeredFromExcerpts(source) ? await answerFromWindows(ports, caller, source.markdown, question, input.temperature) : answer,
      },
    }
  } catch (error) {
    if (error instanceof StepFailure) return { ok: false, ...error.failure }
    throw error
  }
}

export function registerSchemaChatWorkflow(ports: () => SchemaChatPorts): void {
  DBOS.registerWorkflow(async (input: SchemaChatInput) => answerSchemaChatWorkflow(input, ports()), { name: ANSWER_SCHEMA_CHAT })
}
