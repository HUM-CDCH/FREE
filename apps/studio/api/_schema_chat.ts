import { ApiError } from './_http.js'
import {
  executeSchemaSuggestion,
  resolveModelTarget,
  type ModelCaller,
  type ModelDependencies,
} from './_model_execution.js'
import type { GeneralExecutionTarget } from './_provider.js'
import { schemaSourceExcerpts } from './_schema.js'
import { suggestOnRoute, type SchemaModelInput } from './_schema_suggestion.js'
import { classifyChatMessage } from './_chat_intent.js'
import { traceModelCall } from '../server/tracing.js'
import {
  ANSWER_INSTRUCTIONS,
  answerOf,
  answerPrompt,
  combineWindowAnswersPrompt,
  formatWindowAnswers,
  windowAnswerOf,
  NO_SOURCE,
  windowAnswerPrompt,
  type ChatRequest,
  type ChatSource,
  type SchemaChatCall,
  type SchemaChatQuestion,
} from './_schema_chat_core.js'

export {
  ANSWER_INSTRUCTIONS,
  NO_SOURCE,
  answerOf,
  answerPrompt,
  combineWindowAnswersPrompt,
  formatWindowAnswers,
  questionText,
  windowAnswerPrompt,
  type ChatRequest,
  type ChatSource,
  type SchemaChatCall,
  type SchemaChatQuestion,
} from './_schema_chat_core.js'

/** Chat always uses the Assistant route, including when a separate general model edits templates.
 * Resolve only the requested role so its key and availability never depend on the other model.
 */
export async function answerRoute(caller: ModelCaller, call: SchemaChatCall, dependencies: ModelDependencies) {
  const assistant = await resolveModelTarget('schema-edit', call.temperature, undefined, caller, dependencies)
  if (assistant.profile !== 'general') throw new ApiError(409, 'invalid_model_config', 'Choose an Assistant model for chat.')
  return assistant
}

async function ask(target: GeneralExecutionTarget, guidance: string, text: string, call: SchemaChatCall): Promise<string> {
  const { response } = await executeSchemaSuggestion(target, {
    instructions: ANSWER_INSTRUCTIONS,
    guidance,
    documentParts: [{ type: 'text', text }],
    temperature: call.temperature,
    signal: call.signal,
  })
  return response
}

/**
 * What a chat message asks for, read first (`classifyChatMessage`) whatever the state, then done: a question's answer,
 * or a request for Studio; null for a change to the schema (before the first schema, an instruction for it). The model
 * answers from the source as Schema Suggestion reads it (excerpted past `EXCERPT_THRESHOLD`); a long source's question
 * is then answered again from every window (`answerFromWindow`).
 */
export async function readChatMessage(
  target: GeneralExecutionTarget,
  source: ChatSource | null,
  question: SchemaChatQuestion,
  call: SchemaChatCall = {},
): Promise<string | ChatRequest | null> {
  const { intent, focus } = await classifyChatMessage(target, question, call)
  // With no result to change, what is said about the results is said about the template (ADR 0043).
  if (intent === 'edit' || (intent === 'correct' && !question.where?.results)) return null
  if (intent === 'none') return { action: 'none' }
  if (intent !== 'question') return { action: intent, focus }
  const text = source ? schemaSourceExcerpts(source.markdown, source.pageSpans).text : NO_SOURCE
  const response = await ask(target, answerPrompt(question), text, call)
  const answer = await answerOf(response)
  if (answer === null) throw new ApiError(502, 'invalid_model_output', 'The model returned no answer.')
  return answer
}

/** What one window of a long source contributes to the answer; empty when it has nothing relevant. */
export async function answerFromWindow(
  caller: ModelCaller,
  window: { text: string; index: number; count: number },
  question: SchemaChatQuestion,
  call: SchemaChatCall = {},
  dependencies: ModelDependencies = {},
): Promise<string> {
  const response = await ask(await answerRoute(caller, call, dependencies), windowAnswerPrompt(question, window), window.text, call)
  return windowAnswerOf(response)
}

/** One answer for the whole source from its windows' answers, in source order. */
export async function combineWindowAnswers(
  caller: ModelCaller,
  answers: readonly string[],
  question: SchemaChatQuestion,
  call: SchemaChatCall = {},
  dependencies: ModelDependencies = {},
): Promise<string> {
  const text = formatWindowAnswers(answers)
  const response = await ask(await answerRoute(caller, call, dependencies), combineWindowAnswersPrompt(question), text, call)
  const answer = await answerOf(response)
  if (answer === null) throw new ApiError(502, 'invalid_model_output', 'The model returned no answer.')
  return answer
}

/** Before the first template, only an intentional edit becomes an instruction for generation. */
export function answerSchemaChat(
  caller: ModelCaller,
  source: ChatSource,
  message: Pick<SchemaChatQuestion, 'message' | 'history' | 'offer'>,
  call: SchemaChatCall = {},
  dependencies: ModelDependencies = {},
): Promise<string | ChatRequest | null> {
  return traceModelCall('schema-chat', async () => {
    const assistant = await answerRoute(caller, call, dependencies)
    return readChatMessage(assistant, source, { ...message, context: null }, call)
  })
}

/** The Assistant classifies a message. The Template model only receives confirmed edit requests. */
export function respondToSchemaEdit(
  caller: ModelCaller,
  input: SchemaModelInput,
  question: SchemaChatQuestion,
  dependencies: ModelDependencies = {},
): Promise<Awaited<ReturnType<typeof suggestOnRoute>> | { readonly answer: string } | ChatRequest> {
  return traceModelCall('schema-chat', async () => {
    const assistant = await answerRoute(caller, input, dependencies)
    const read = await readChatMessage(assistant, input.document.markdown
      ? { markdown: input.document.markdown, pageSpans: input.document.pageSpans }
      : null, question, input)
    if (typeof read === 'string') return { answer: read }
    if (read !== null) return read
    const suggestion = await resolveModelTarget('schema-suggestion', input.temperature, undefined, caller, dependencies)
    return suggestOnRoute(suggestion, input, dependencies)
  }, (result) => ('answer' in result || 'action' in result ? result : result.template))
}
