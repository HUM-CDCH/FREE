import { convertMessages } from '@earendil-works/pi-ai/api/openai-completions'
import {
  getCurrentTools,
  type Model,
  type TranscriptContext,
  type Tool,
} from '@earendil-works/pi-ai'

// Pi's published converter takes a resolved compatibility profile. Freeze it
// for the deployment's local OpenAI chat endpoint so replay does not depend on
// heuristics for a vendor hostname or the operator's models.json.
const compat: Parameters<typeof convertMessages>[2] = {
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsReasoningEffort: false,
  supportsUsageInStreaming: false,
  supportsFinishReason: true,
  maxTokensField: 'max_tokens',
  requiresToolResultName: false,
  requiresAssistantAfterToolResult: false,
  requiresNonNullAssistantContent: false,
  requiresToolsWithToolHistory: false,
  requiresThinkingAsText: false,
  requiresReasoningContentOnAssistantMessages: false,
  thinkingFormat: 'openai',
  openRouterRouting: {},
  vercelGatewayRouting: {},
  chatTemplateArgs: {},
  chatTemplateKwargs: {},
  zaiToolStream: false,
  supportsStrictMode: false,
  supportsOpenAIGrammarTools: false,
  supportsMidConvoSystemMessages: false,
  supportsMidConvoToolAdditions: false,
  sendSessionAffinityHeaders: false,
  sessionAffinityFormat: 'openai',
  supportsLongCacheRetention: false,
}

export function chatRequest(
  model: Model<string>,
  context: TranscriptContext,
  maxTokens: number,
  admittedTools: Tool[],
) {
  const localModel: Model<'openai-completions'> = {
    ...model,
    api: 'openai-completions',
    compat,
  }
  const active = new Set(getCurrentTools(context.messages).map((tool) => tool.name))
  const tools = admittedTools
    .filter((tool) => active.has(tool.name))
    .map(({ name, description, parameters }) => ({
      type: 'function',
      function: { name, description, parameters },
    }))
  // The admitted endpoint accepts text-only chat. Keep the model-visible text
  // verbatim when Pi represents it as adjacent OpenAI text content parts.
  const messages = convertMessages(localModel, context, compat).map(
    (message) => {
      if (!Array.isArray(message.content)) return message
      const text = message.content
        .map((part) => {
          if (part.type !== 'text')
            throw new Error('Pi Article supports only text')
          return part.text
        })
        .join('')
      return { ...message, content: text }
    },
  )
  return {
    model: model.id,
    messages,
    ...(tools.length && { tools, tool_choice: 'required' }),
    max_tokens: maxTokens,
    temperature: 0,
    stream: false,
  }
}
