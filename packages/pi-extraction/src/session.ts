import {
  createAssistantMessageEventStream,
  InMemoryCredentialStore,
  type AssistantMessage,
  type Tool,
} from '@earendil-works/pi-ai'
import {
  createAgentSession,
  createExtensionRuntime,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type FileEntry,
  type ResourceLoader,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent'

import { chatRequest } from './request.ts'

export interface Start {
  type: 'start'
  instructions: string
  prompt: string
  model: { id: string; contextWindow: number; maxTokens: number }
  tools: Tool[]
  entries?: FileEntry[]
  compact?: boolean
  sessionId: string
}

export type Exchange = (request: Record<string, unknown>) => Promise<unknown>
const terminalEntry = 'free-extraction-finished'
const repairEntry = 'free-extraction-prose-repair'
const repairPrompt =
  'Save the value you just reported by calling propose with its field and source evidence. ' +
  'Use propose.items with a source selector or saved anchor. When every value has been saved, call finish alone.'

// An explicit loader keeps discovery of shell tools, extensions, prompts and
// project or operator files out of the admitted extraction.
function resources(instructions: string): ResourceLoader {
  const extensions = {
    extensions: [],
    errors: [],
    runtime: createExtensionRuntime(),
  }
  return {
    getExtensions: () => extensions,
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => instructions,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources() {},
    async reload() {},
  }
}

function checkedResponse(raw: unknown, modelId: string): AssistantMessage {
  const msg = raw as AssistantMessage
  if (
    msg?.role !== 'assistant' ||
    msg.model !== modelId ||
    msg.provider !== 'free' ||
    msg.api !== 'free-capture' ||
    !Array.isArray(msg.content) ||
    !msg.usage ||
    !Number.isFinite(msg.timestamp) ||
    !['stop', 'length', 'toolUse', 'error', 'aborted'].includes(msg.stopReason)
  ) {
    throw new Error('Invalid FREE captured assistant message')
  }
  const tokenCounts = [
    msg.usage.input,
    msg.usage.output,
    msg.usage.cacheRead,
    msg.usage.cacheWrite,
    msg.usage.totalTokens,
  ]
  if (
    tokenCounts.some((count) => !Number.isSafeInteger(count) || count < 0) ||
    msg.content.some((part) => {
      if (part.type === 'text') return typeof part.text !== 'string'
      if (part.type === 'thinking') return typeof part.thinking !== 'string'
      return (
        part.type !== 'toolCall' ||
        !part.arguments ||
        typeof part.arguments !== 'object' ||
        Array.isArray(part.arguments)
      )
    })
  ) {
    throw new Error('Invalid FREE captured content or usage')
  }
  const calls = msg.content.filter((part) => part.type === 'toolCall')
  if (
    (msg.stopReason === 'toolUse' && calls.length === 0) ||
    (calls.length > 0 && msg.stopReason !== 'toolUse') ||
    calls.some((call) => !call.id || !call.name) ||
    new Set(calls.map((call) => call.id)).size !== calls.length
  ) {
    throw new Error('Inconsistent captured tool calls')
  }
  return msg
}

export async function run(start: Start, exchange: Exchange): Promise<string> {
  const { model, tools, sessionId } = start
  if (
    start.type !== 'start' ||
    !start.instructions ||
    !start.prompt ||
    !sessionId ||
    !model?.id ||
    !Number.isSafeInteger(model.contextWindow) ||
    model.contextWindow < 1 ||
    !Number.isSafeInteger(model.maxTokens) ||
    model.maxTokens < 1 ||
    model.maxTokens > model.contextWindow ||
    !Array.isArray(tools) ||
    !tools.length
  ) {
    throw new Error('Invalid FREE start envelope')
  }
  const names = tools.map((tool) => tool.name)
  if (
    new Set(names).size !== names.length ||
    tools.some(
      (tool) =>
        !/^[a-z][a-z0-9_]*$/.test(tool.name) ||
        (tool.parameters as { type?: string })?.type !== 'object',
    )
  ) {
    throw new Error('Invalid FREE tool definitions')
  }
  if (
    start.entries !== undefined &&
    (start.entries[0]?.type !== 'session' || start.entries[0].id !== sessionId)
  )
    throw new Error('Session checkpoint identity mismatch')

  // A fixed virtual cwd keeps paths in Pi's context independent of deployment.
  const cwd = '/'
  const manager = SessionManager.inMemory(cwd, { id: sessionId }, start.entries)
  const leaf = manager.getLeafEntry()
  if (leaf?.type === 'custom' && leaf.customType === terminalEntry)
    return 'finish'
  const checkpoint = async () => {
    await exchange({
      type: 'checkpoint',
      entries: [manager.getHeader(), ...manager.getEntries()],
    })
  }
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  })
  const price = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  let purpose: 'turn' | 'compaction' = 'turn'
  let callCount = 0
  let finished = false
  let transportFailure: unknown
  let lastStop = 'error'
  runtime.registerProvider('free', {
    api: 'free-capture',
    baseUrl: 'stdio://free',
    apiKey: 'stdio',
    models: [
      {
        ...model,
        name: model.id,
        input: ['text'],
        reasoning: false,
        cost: price,
      },
    ],
    streamSimple(_model, context, options) {
      const stream = createAssistantMessageEventStream()
      async function generate() {
        // Only provider boundaries can be resumed via Agent.continue(). Replaying
        // a committed response re-enters Pi's tool batch with its original ids.
        if (transportFailure) throw transportFailure
        await checkpoint()
        const maxTokens = Math.min(
          model.maxTokens,
          options?.maxTokens ?? model.maxTokens,
        )
        // A session gets one prose correction. Once Pi records it, every later
        // ordinary generation must use tools; a second prose reply is an
        // attempt-local model failure, so Retry can request it again.
        const repair = manager.getEntries().some(
          (entry) => entry.type === 'custom' && entry.customType === repairEntry,
        )
        const raw = await exchange({
          type: 'generate',
          purpose: purpose === 'turn' && repair ? 'repair' : purpose,
          request: chatRequest(_model, context, maxTokens, tools),
        })
        const message = checkedResponse(raw, model.id)
        callCount = message.content.filter((part) => part.type === 'toolCall').length
        lastStop = message.stopReason
        if (
          message.stopReason === 'error' ||
          message.stopReason === 'aborted'
        ) {
          stream.push({
            type: 'error',
            reason: message.stopReason,
            error: message,
          })
        } else if (
          message.stopReason === 'stop' ||
          message.stopReason === 'length' ||
          message.stopReason === 'toolUse'
        ) {
          stream.push({ type: 'done', reason: message.stopReason, message })
        }
        stream.end()
      }
      void generate().catch((error: unknown) => {
        transportFailure = error
        // Pi's stream consumers wait for a terminal event even on host EOF.
        const failed: AssistantMessage = {
          role: 'assistant',
          content: [],
          api: 'free-capture',
          provider: 'free',
          model: model.id,
          timestamp: Date.now(),
          stopReason: 'error',
          errorMessage: 'FREE capture failed',
          usage: { ...price, totalTokens: 0, cost: { ...price, total: 0 } },
        }
        stream.push({ type: 'error', reason: 'error', error: failed })
        stream.end()
      })
      return stream
    },
  })
  const chosen = runtime.getModel('free', model.id)
  if (!chosen) throw new Error('FREE capture provider registration failed')
  const customTools: ToolDefinition[] = tools.map((tool) => ({
    ...tool,
    // FREE validates the captured object and journals failures before returning feedback.
    // The provider still advertises each tool's complete admitted schema.
    parameters: { type: 'object' },
    label: tool.name,
    executionMode: 'sequential',
    async execute(toolCallId, args) {
      if (tool.name === 'finish' && callCount !== 1)
        throw new Error('Call finish alone in a turn')
      if (transportFailure) throw transportFailure
      try {
        const reply = (await exchange({
          type: 'tool',
          name: tool.name,
          toolCallId,
          args,
        })) as {
          content: { type: 'text'; text: string }[]
          details?: { finished?: boolean }
        }
        if (
          !Array.isArray(reply?.content) ||
          reply.content.some(
            (part) => part?.type !== 'text' || typeof part.text !== 'string',
          )
        ) {
          throw new Error('Invalid FREE tool result')
        }
        finished = tool.name === 'finish' && reply.details?.finished === true
        return {
          content: reply.content,
          details: reply.details,
          terminate: finished,
        }
      } catch (error) {
        transportFailure = error
        throw error
      }
    },
  }))
  const { session } = await createAgentSession({
    cwd,
    agentDir: '/free-pi',
    model: chosen,
    modelRuntime: runtime,
    thinkingLevel: 'off',
    resourceLoader: resources(start.instructions),
    sessionManager: manager,
    customTools,
    tools: names,
    settingsManager: SettingsManager.inMemory({
      compaction: {
        enabled: false,
        // The host schedules compaction from the pinned context limit. Match
        // Pi's retained tail to this local model instead of its 20k default.
        keepRecentTokens: Math.max(
          1,
          Math.min(20_000, Math.floor(model.contextWindow / 32)),
        ),
      },
      retry: { enabled: false, provider: { maxRetries: 0 } },
      cacheWarming: 'off',
    }),
  })
  try {
    if (start.compact && !start.entries)
      throw new Error('Compaction requires a saved provider boundary')
    // A compaction record as leaf means its approved result was already applied.
    if (start.compact && leaf?.type !== 'compaction') {
      purpose = 'compaction'
      const instructions =
        'Preserve the requested field IDs, unread source cursors, saved candidate and evidence references, ' +
        'conflicts, and unresolved fields. Use status to recover current coverage before finishing.'
      try {
        await session.compact(instructions)
      } catch (error) {
        // The SDK can keep the entire short history even when the exact wire is full.
        // This refusal precedes generation and therefore consumes no capture ordinal.
        if (
          !(error instanceof Error) ||
          error.message !== 'Nothing to compact (session too small)'
        ) throw error
        session.settingsManager.applyOverrides({
          compaction: { keepRecentTokens: 1 },
        })
        await session.compact(instructions)
      }
      purpose = 'turn'
      await checkpoint()
    }
    if (start.entries) await session.agent.continue()
    else await session.prompt(start.prompt, { expandPromptTemplates: false })
    await session.waitForIdle()
    if (transportFailure) throw transportFailure
    // A narrative reply has no authority over candidates. Keep the reply in
    // Pi's transcript and admit one separate, captured correction for Article.
    if (
      !finished &&
      lastStop === 'stop' &&
      names.includes('propose') &&
      names.includes('finish') &&
      !manager
        .getEntries()
        .some(
          (entry) =>
            entry.type === 'custom' && entry.customType === repairEntry,
        )
    ) {
      manager.appendCustomEntry(repairEntry)
      await session.prompt(repairPrompt, { expandPromptTemplates: false })
      await session.waitForIdle()
      if (transportFailure) throw transportFailure
    }
    if (finished) {
      manager.appendCustomEntry(terminalEntry)
      await checkpoint()
      return 'finish'
    }
    return lastStop
  } finally {
    session.dispose()
  }
}
