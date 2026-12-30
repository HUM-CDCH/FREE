import { ApiError } from './_http.js'
import { executeSchemaSuggestion } from './_model_execution.js'
import type { GeneralExecutionTarget } from './_provider.js'
import {
  CHAT_INTENT_INSTRUCTIONS,
  chatIntentOf,
  chatIntentPrompt,
  type ChatMessageToClassify,
  type ClassifiedMessage,
} from './_chat_intent_core.js'

export {
  CHAT_INTENTS,
  CHAT_INTENT_INSTRUCTIONS,
  chatIntentOf,
  chatIntentPrompt,
  type ChatIntent,
  type ChatMessageToClassify,
  type ClassifiedMessage,
} from './_chat_intent_core.js'

/** Only a recognized intent may authorize a request to the separate Template model. */
export async function classifyChatMessage(
  target: GeneralExecutionTarget,
  message: ChatMessageToClassify,
  call: Readonly<{ temperature?: number; signal?: AbortSignal }> = {},
): Promise<ClassifiedMessage> {
  const { response } = await executeSchemaSuggestion(target, {
    instructions: CHAT_INTENT_INSTRUCTIONS,
    guidance: chatIntentPrompt(message),
    // The intent is the message's own: the document is not read to classify it.
    documentParts: [{ type: 'text', text: '(Not needed to classify the message.)' }],
    temperature: call.temperature,
    signal: call.signal,
  })
  const classification = await chatIntentOf(response)
  if (!classification) throw new ApiError(502, 'invalid_model_output', 'The Assistant did not classify the message.')
  return classification
}
