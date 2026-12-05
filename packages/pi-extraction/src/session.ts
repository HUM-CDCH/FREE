import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { InMemoryCredentialStore, type Tool } from '@earendil-works/pi-ai'
import { createAgentSession, createExtensionRuntime, ModelRuntime, SessionManager, SettingsManager, type ResourceLoader, type ToolDefinition } from '@earendil-works/pi-coding-agent'

export interface Start {
  type: 'start'; instructions: string; prompt: string; tools: Tool[]; sessionPath: string
  model: { id: string; baseUrl: string; contextWindow: number; maxTokens: number; timeoutMs: number }
}
export type Exchange = (request: Record<string, unknown>) => Promise<unknown>
type ToolReply = { content: { type: 'text'; text: string }[]; details?: { finished?: boolean } }

const resources = (instructions: string): ResourceLoader => ({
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
})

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
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false })
  runtime.registerProvider('free', {
    api: 'openai-completions', baseUrl: model.baseUrl, apiKey: 'deployment',
    models: [{ id: model.id, name: model.id, contextWindow: model.contextWindow, maxTokens: model.maxTokens, input: ['text'], reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  })
  const chosen = runtime.getModel('free', model.id)
  if (!chosen) throw new Error('Extraction model is unavailable')
  let finished = false, stopped = false, lastStop = 'error', failure: unknown, guidance = initial.guidance
  const rejected: Record<string, unknown>[] = []
  const flushRejected = async () => { while (rejected.length) await exchange(rejected.shift()!) }
  const customTools: ToolDefinition[] = tools.map((tool) => ({
    ...tool, label: tool.name, executionMode: 'sequential',
    async execute(toolCallId, args) {
      if (failure) throw failure
      if (tool.name === 'finish' && session.messages.findLast((m) => m.role === 'assistant')?.content.filter((p) => p.type === 'toolCall').length !== 1)
        throw new Error('Call finish alone in a separate turn after all other tools have completed.')
      try {
        await flushRejected()
        const reply = (await exchange({ type: 'tool', name: tool.name, toolCallId, args })) as ToolReply
        finished ||= tool.name === 'finish' && reply.details?.finished === true
        return { ...reply, details: reply.details, terminate: finished }
      } catch (error) { failure = error; throw error }
    },
  }))
  const { session } = await createAgentSession({
    cwd: '/', agentDir: dirname(sessionPath), model: chosen, modelRuntime: runtime, thinkingLevel: 'off',
    resourceLoader: resources(start.instructions), sessionManager: SessionManager.open(sessionPath, undefined, '/'),
    customTools, tools: tools.map((t) => t.name),
    settingsManager: SettingsManager.inMemory({
      compaction: { enabled: true, reserveTokens: model.maxTokens, keepRecentTokens: Math.max(1, Math.min(20_000, Math.floor(model.contextWindow / 4))) },
      retry: { enabled: true, maxRetries: 2, provider: { maxRetries: 0, timeoutMs: model.timeoutMs } }, cacheWarming: 'off',
    }),
  })
  const nativeStream = session.agent.streamFunction
  session.agent.streamFunction = async (target, context, options) => {
    let idle: ReturnType<typeof setTimeout> | undefined
    const progress = () => { clearTimeout(idle); idle = setTimeout(() => { failure = new Error('Model stream timed out waiting for the next piece'); void session.abort() }, model.timeoutMs) }
    try {
      const response = await nativeStream(target, context, {
        ...options, onResponse: (r, t) => { progress(); return options?.onResponse?.(r, t) }, onProviderStreamEvent: (d, t) => { progress(); return options?.onProviderStreamEvent?.(d, t) },
      })
      void response.result().finally(() => clearTimeout(idle)).catch(() => {})
      return response
    } catch (error) { clearTimeout(idle); throw error }
  }
  const transformContext = session.agent.transformContext
  session.agent.transformContext = async (messages, signal) => {
    const context = await transformContext?.(messages, signal) ?? messages
    return guidance ? [...context, { role: 'custom', customType: 'free-current-guidance', content: guidance, display: false, timestamp: Date.now() }] : context
  }
  session.subscribe((event) => {
    if (event.type === 'message_end' && event.message.role === 'assistant') lastStop = event.message.stopReason
    if (event.type === 'tool_execution_end' && event.toolName === 'propose' && event.isError) {
      const call = session.messages.findLast((m) => m.role === 'assistant')?.content.find((p) => p.type === 'toolCall' && p.id === event.toolCallId)
      if (call?.type === 'toolCall') rejected.push({ type: 'tool', name: 'propose', toolCallId: call.id, args: call.arguments, error: 'Pi rejected tool arguments' })
    }
  })
  const stopAuto = () => { session.setAutoRetryEnabled(false); session.setAutoCompactionEnabled(false) }
  const finishTurn = session.agent.finishTurn
  session.agent.finishTurn = async (turn, signal) => {
    try {
      const decision = await finishTurn?.(turn, signal)
      if (failure) throw failure
      await flushRejected()
      if (finished || stopped) { stopAuto(); return { action: 'end' } }
      const control = await boundary()
      stopped = control.stop
      if (stopped) { stopAuto(); return { action: 'end' } }
      if (control.guidance !== undefined) guidance = control.guidance
      return decision || undefined
    } catch (error) { stopAuto(); throw error }
  }
  try {
    await session.prompt(start.prompt, { expandPromptTemplates: false })
    await session.waitForIdle()
    if (failure) throw failure
    return finished ? 'finish' : stopped ? 'boundary' : lastStop
  } finally { session.dispose() }
}

async function main() {
  const send = (message: unknown) => process.stdout.write(JSON.stringify(message) + '\n')
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const disconnected = () => process.exit(1)
  process.stdin.once('end', disconnected)
  rl.on('close', disconnected)
  const it = rl[Symbol.asyncIterator]()
  const read = async () => {
    const next = await it.next()
    if (next.done) throw new Error('FREE bridge closed')
    return JSON.parse(next.value) as Record<string, unknown>
  }
  let sequence = 0
  try {
    const start = (await read()) as unknown as Start
    const stopReason = await run(start, async (request) => {
      const id = ++sequence
      send({ ...request, id })
      const reply = await read()
      if (reply?.id !== id) throw new Error('FREE bridge reply id mismatch')
      if (typeof reply.error === 'string') throw new Error(reply.error)
      if (!Object.hasOwn(reply, 'result')) throw new Error('FREE bridge reply missing result')
      return reply.result
    })
    send({ type: 'done', stopReason })
  } catch (error) {
    send({ type: 'error', error: error instanceof Error ? error.message : 'Pi extraction failed' })
    process.exitCode = 1
  } finally {
    process.stdin.off('end', disconnected)
    rl.off('close', disconnected)
    await it.return?.()
    rl.close()
    process.stdin.destroy()
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) void main()
