import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { InMemoryCredentialStore, type Tool } from '@earendil-works/pi-ai'
import {
  createAgentSession,
  createExtensionRuntime,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ResourceLoader,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent'

export interface Start {
  type: 'start'
  instructions: string
  prompt: string
  model: {
    id: string
    baseUrl: string
    contextWindow: number
    maxTokens: number
    timeoutMs: number
  }
  tools: Tool[]
  sessionPath: string
}

export type Exchange = (request: Record<string, unknown>) => Promise<unknown>
type ToolReply = {
  content: { type: 'text'; text: string }[]
  details?: { finished?: boolean }
}

// Extraction never discovers operator files, shell tools, extensions or secrets.
function resources(instructions: string): ResourceLoader {
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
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

export async function run(start: Start, exchange: Exchange): Promise<string> {
  const { model, tools, sessionPath } = start
  const boundary = async () => {
    const reply = (await exchange({ type: 'boundary' })) as { stop: boolean; guidance?: string }
    if (typeof reply?.stop !== 'boolean') throw new Error('Invalid FREE boundary reply')
    return reply
  }
  const initial = await boundary()
  if (initial.stop) return 'boundary'

  mkdirSync(dirname(sessionPath), { recursive: true, mode: 0o700 })
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  })
  runtime.registerProvider('free', {
    api: 'openai-completions',
    baseUrl: model.baseUrl,
    apiKey: 'deployment',
    models: [{
      id: model.id,
      name: model.id,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      input: ['text'],
      reasoning: false,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }],
  })
  const chosen = runtime.getModel('free', model.id)
  if (!chosen) throw new Error('Extraction model is unavailable')
  let finished = false
  let stopped = false
  let failure: unknown
  let lastStop = 'error'
  const rejected: Record<string, unknown>[] = []
  const flushRejected = async () => {
    while (rejected.length) await exchange(rejected.shift()!)
  }
  const customTools: ToolDefinition[] = tools.map((tool) => ({
    ...tool,
    label: tool.name,
    executionMode: 'sequential',
    async execute(toolCallId, args) {
      if (failure) throw failure
      if (tool.name === 'finish') {
        const assistant = session.messages.findLast((message) => message.role === 'assistant')
        if (assistant?.content.filter((part) => part.type === 'toolCall').length !== 1)
          throw new Error('Call finish alone in a separate turn after all other tools have completed.')
      }
      try {
        // A native validation failure must reach FREE before a later finish in this batch.
        await flushRejected()
        const reply = (await exchange({ type: 'tool', name: tool.name, toolCallId, args })) as ToolReply
        finished ||= tool.name === 'finish' && reply.details?.finished === true
        return { ...reply, details: reply.details, terminate: finished }
      } catch (error) {
        failure = error
        throw error
      }
    },
  }))
  const { session } = await createAgentSession({
    cwd: '/',
    agentDir: dirname(sessionPath),
    model: chosen,
    modelRuntime: runtime,
    thinkingLevel: 'off',
    resourceLoader: resources(start.instructions),
    sessionManager: SessionManager.open(sessionPath, undefined, '/'),
    customTools,
    tools: tools.map((tool) => tool.name),
    settingsManager: SettingsManager.inMemory({
      compaction: {
        enabled: true,
        reserveTokens: model.maxTokens,
        keepRecentTokens: Math.max(1, Math.min(20_000, Math.floor(model.contextWindow / 4))),
      },
      retry: { enabled: true, maxRetries: 2, provider: { maxRetries: 0, timeoutMs: model.timeoutMs } },
      cacheWarming: 'off',
    }),
  })
  // Pi's HTTP timeout ends at response headers; native hooks cover stream idleness,
  // including compaction, without imposing a deadline on a progressing response.
  const nativeStream = session.agent.streamFunction
  session.agent.streamFunction = async (target, context, options) => {
    let idle: ReturnType<typeof setTimeout> | undefined
    const progress = () => {
      clearTimeout(idle)
      idle = setTimeout(() => {
        failure = new Error('Model stream timed out waiting for the next piece')
        void session.abort()
      }, model.timeoutMs)
    }
    const response = await nativeStream(target, context, {
      ...options,
      onResponse: (reply, target) => {
        progress()
        return options?.onResponse?.(reply, target)
      },
      onProviderStreamEvent: (data, target) => {
        progress()
        return options?.onProviderStreamEvent?.(data, target)
      },
    })
    void response.result().then(() => clearTimeout(idle))
    return response
  }
  // Current examples are request context, never journal entries or compaction input.
  let guidance = initial.guidance
  const transformContext = session.agent.transformContext
  session.agent.transformContext = async (messages, signal) => {
    const context = await transformContext?.(messages, signal) ?? messages
    return guidance ? [...context, {
      role: 'custom', customType: 'free-current-guidance', content: guidance,
      display: false, timestamp: Date.now(),
    }] : context
  }
  session.subscribe((event) => {
    if (event.type === 'message_end' && event.message.role === 'assistant')
      lastStop = event.message.stopReason
    if (event.type === 'tool_execution_end' && event.toolName === 'propose' && event.isError) {
      const assistant = session.messages.findLast((message) => message.role === 'assistant')
      const call = assistant?.content.find((part) => part.type === 'toolCall' && part.id === event.toolCallId)
      if (call?.type === 'toolCall') rejected.push({
        type: 'tool', name: 'propose', toolCallId: call.id, args: call.arguments,
        error: 'Pi rejected tool arguments',
      })
    }
  })
  const finishTurn = session.agent.finishTurn
  session.agent.finishTurn = async (turn, signal) => {
    try {
      const decision = await finishTurn?.(turn, signal)
      if (failure) throw failure
      await flushRejected()
      // Pause and Stop drain the admitted turn and its tools before stopping.
      const control = await boundary()
      stopped = control.stop
      if (finished || stopped) {
        session.setAutoRetryEnabled(false)
        session.setAutoCompactionEnabled(false)
        return { action: 'end' }
      }
      if (control.guidance !== undefined) guidance = control.guidance
      return decision || undefined
    } catch (error) {
      session.setAutoRetryEnabled(false)
      session.setAutoCompactionEnabled(false)
      throw error
    }
  }
  try {
    // Pi restores history and repairs orphan tool calls; FREE supplies saved work
    // in the prompt/tools and deduplicates application values, not HTTP requests.
    await session.prompt(start.prompt, { expandPromptTemplates: false })
    await session.waitForIdle()
    if (failure) throw failure
    return finished ? 'finish' : stopped ? 'boundary' : lastStop
  } finally {
    session.dispose()
  }
}
