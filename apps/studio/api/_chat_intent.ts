import { executeSchemaSuggestion } from './_model_execution.js'
import type { GeneralExecutionTarget } from './_provider.js'
import {
  CHAT_INTENT_FALLBACK,
  CHAT_INTENT_INSTRUCTIONS,
  chatIntentOf,
  chatIntentPrompt,
  type ChatMessageToClassify,
  type ClassifiedMessage,
} from './_chat_intent_core.js'

export {
  CHAT_INTENTS,
  CHAT_INTENT_FALLBACK,
  CHAT_INTENT_INSTRUCTIONS,
  chatIntentOf,
  chatIntentPrompt,
  type ChatIntent,
  type ChatMessageToClassify,
  type ClassifiedMessage,
} from './_chat_intent_core.js'

/** What a chat message asks for, read by the chat's general route before anything is answered or changed; a reply that
 *  names no intent is an `edit`. */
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
  return (await chatIntentOf(response)) ?? CHAT_INTENT_FALLBACK
}
