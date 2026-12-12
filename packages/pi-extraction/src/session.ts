import { existsSync, lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { InMemoryCredentialStore } from '@earendil-works/pi-ai'
import {
  type AgentSession,
  createAgentSession,
  createGrepToolDefinition,
  createReadToolDefinition,
  DefaultResourceLoader,
  type ExtensionFactory,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent'

process.env.PI_OFFLINE = '1'

type ToolSchema = ToolDefinition['parameters']

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/

export interface Start {
  type: 'start'
  workDir: string
  agentDir: string
  runDir: string
  pageFiles: string[]
  extractionId: string
  selectionId: string
  model: {
    id: string
    baseUrl: string
    maxTokens: number
    contextTokens: number
  }
  systemPrompt: string
  userMessage: string
}

export interface SessionTelemetry {
  tokens: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    total: number
  }
  assistantMessages: number
  toolCalls: number
  compactions: number
  retries: number
}

export interface RunResult {
  stopReason: string
  openedFiles: string[]
  telemetry: SessionTelemetry
}

export type Exchange = (request: Record<string, unknown>) => Promise<Record<string, unknown>>

export function computeCompactionSettings(providerMaxTokens: number, contextTokens: number): {
  maxTokens: number
  reserveTokens: number
  keepRecentTokens: number
} {
  if (!Number.isInteger(contextTokens) || contextTokens < 8) {
    throw new Error('Invalid Pi model contextTokens')
  }
  if (!Number.isInteger(providerMaxTokens) || providerMaxTokens < 1) {
    throw new Error('Invalid Pi model maxTokens')
  }
  const eighth = Math.floor(contextTokens / 8)
  const maxTokens = Math.min(providerMaxTokens, eighth)
  const reserveTokens = Math.min(maxTokens + 1024, Math.max(0, contextTokens - 1))
  const keepRecentTokens = eighth
  return { maxTokens, reserveTokens, keepRecentTokens }
}

function isWithinRealDir(baseDir: string, target: string): boolean {
  const rel = relative(baseDir, target)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

export function confinePath(
  rawPath: string,
  realWorkDir: string,
  options: { allowDot?: boolean; mustExist?: boolean } = {},
): string {
  if (typeof rawPath !== 'string') {
    throw new Error('Path must be a string')
  }
  if (rawPath.length === 0 || rawPath.trim().length === 0 || rawPath !== rawPath.trim()) {
    throw new Error('Path must be a non-empty workspace-relative path')
  }
  if (rawPath.includes('\0')) {
    throw new Error('NUL bytes are not allowed in paths')
  }
  if (UNICODE_SPACES.test(rawPath)) {
    throw new Error('Unicode space characters are not allowed in paths')
  }
  if (rawPath.startsWith('@') || rawPath.startsWith('~')) {
    throw new Error('Path prefixes @ and ~ are not allowed')
  }
  if (/^file:/i.test(rawPath)) {
    throw new Error('file: URLs are not allowed')
  }
  if (/^[a-zA-Z]:/.test(rawPath) || rawPath.includes('\\')) {
    throw new Error('Drive prefixes and backslashes are not allowed')
  }
  if (isAbsolute(rawPath) || posix.isAbsolute(rawPath) || win32.isAbsolute(rawPath)) {
    throw new Error('Absolute paths are not allowed')
  }
  if (rawPath.split('/').includes('..')) {
    throw new Error('Path escapes workspace')
  }

  const candidate = resolve(realWorkDir, rawPath)
  const rel = relative(realWorkDir, candidate)
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    throw new Error('Path escapes workspace')
  }
  if (!options.allowDot && (rel === '' || rel === '.')) {
    throw new Error('Path must refer to a file inside workspace')
  }

  const segments = rel === '' || rel === '.' ? [] : rel.split(sep).filter(Boolean)
  let current = realWorkDir
  let targetExists = true
  for (const segment of segments) {
    current = join(current, segment)
    let stat
    try {
      stat = lstatSync(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        targetExists = false
        break
      }
      throw error
    }
    if (stat.isSymbolicLink()) {
      throw new Error('Symlinks are not permitted in workspace paths')
    }
    const realCurrent = realpathSync(current)
    if (!isWithinRealDir(realWorkDir, realCurrent)) {
      throw new Error('Path resolves outside workspace')
    }
  }

  const canonicalRelPath = rel === '' || rel === '.' ? '.' : rel.split(sep).join('/')
  if (options.mustExist && !targetExists) {
    throw new Error(`Path not found: ${canonicalRelPath}`)
  }
  return canonicalRelPath
}

function validateGrepGlob(glob: unknown): void {
  if (glob === undefined) return
  if (typeof glob !== 'string') {
    throw new Error('grep glob must be a string')
  }
  if (
    glob.includes('\0') ||
    glob.includes('\\') ||
    isAbsolute(glob) ||
    posix.isAbsolute(glob) ||
    win32.isAbsolute(glob) ||
    glob === '..' ||
    glob.startsWith('../') ||
    glob.includes('/../')
  ) {
    throw new Error('Invalid grep glob pattern')
  }
}

export function redactError(error: unknown, fallback = 'Pi extraction failed'): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : fallback
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f\ud800-\udfff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return fallback
  return cleaned.length > 240 ? cleaned.slice(0, 237) + '...' : cleaned
}

function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === 'AbortError' || /\babort(?:ed)?\b/i.test(error.message)
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const obj = v as Record<string, unknown>
      return Object.fromEntries(
        Object.keys(obj)
          .sort()
          .map((k) => [k, obj[k]]),
      )
    }
    return v
  })
}

function validateStart(start: Start): void {
  if (!start || start.type !== 'start') {
    throw new Error('Invalid start frame')
  }
  for (const [key, val] of [
    ['workDir', start.workDir],
    ['agentDir', start.agentDir],
    ['runDir', start.runDir],
    ['extractionId', start.extractionId],
    ['selectionId', start.selectionId],
    ['systemPrompt', start.systemPrompt],
    ['userMessage', start.userMessage],
  ] as const) {
    if (typeof val !== 'string' || val.length === 0) {
      throw new Error(`Missing or invalid start.${key}`)
    }
  }
  if (!Array.isArray(start.pageFiles) || start.pageFiles.some((f) => typeof f !== 'string' || f.length === 0)) {
    throw new Error('Invalid start.pageFiles')
  }
  if (!start.model || typeof start.model.id !== 'string' || !start.model.id || typeof start.model.baseUrl !== 'string' || !start.model.baseUrl) {
    throw new Error('Invalid start.model')
  }
}

export async function run(start: Start, exchange: Exchange): Promise<RunResult> {
  process.env.PI_OFFLINE = '1'
  validateStart(start)

  const realWorkDir = realpathSync(start.workDir)
  if (!statSync(realWorkDir).isDirectory()) {
    throw new Error('workDir must be an existing directory')
  }

  mkdirSync(start.agentDir, { recursive: true })
  const sessionDir = join(start.runDir, '.pi', start.extractionId, start.selectionId)
  mkdirSync(sessionDir, { recursive: true })

  const { maxTokens, reserveTokens, keepRecentTokens } = computeCompactionSettings(
    start.model.maxTokens,
    start.model.contextTokens,
  )

  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: true, reserveTokens, keepRecentTokens },
    retry: { enabled: true, maxRetries: 2 },
    cacheWarming: 'off',
  })

  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  })
  modelRuntime.registerProvider('free', {
    baseUrl: start.model.baseUrl,
    api: 'openai-completions',
    apiKey: 'deployment',
    models: [
      {
        id: start.model.id,
        name: start.model.id,
        api: 'openai-completions',
        reasoning: false,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: start.model.contextTokens,
        maxTokens,
        samplingParams: {
          temperature: 0,
          chat_template_kwargs: { enable_thinking: false },
          parallel_tool_calls: false,
        },
        compat: { maxTokensField: 'max_tokens' },
      },
    ],
  })
  const model = modelRuntime.getModel('free', start.model.id)
  if (!model) {
    throw new Error('configured Pi extraction model is missing')
  }

  const pageFilesSet = new Set(start.pageFiles)
  const openedFiles = new Set<string>()
  const seenNonMutatingCalls = new Set<string>()
  let repeatNonMutatingCount = 0
  let repeatSteerSent = false
  let turnHadNonMutatingRepeat = false
  let lastRepeatKind: 'read_grep' | 'failed_save' | null = null
  let lastMutatingToolCallId: string | null = null
  let boundaryStopped = false
  let fatalError: unknown
  let sessionRef: AgentSession | undefined

  const resetRepeatGuard = () => {
    seenNonMutatingCalls.clear()
    repeatNonMutatingCount = 0
    repeatSteerSent = false
    turnHadNonMutatingRepeat = false
    lastRepeatKind = null
  }

  const recordNonMutatingCall = (key: string, kind: 'read_grep' | 'failed_save' = 'read_grep') => {
    if (seenNonMutatingCalls.has(key)) {
      repeatNonMutatingCount += 1
      turnHadNonMutatingRepeat = true
      lastRepeatKind = kind
    } else {
      seenNonMutatingCalls.add(key)
    }
  }

  const abortSession = (ctx: { abort: () => void }) => {
    sessionRef?.clearQueue()
    sessionRef?.setAutoCompactionEnabled(false)
    sessionRef?.setAutoRetryEnabled(false)
    ctx.abort()
  }

  const extensionFactory: ExtensionFactory = (pi) => {
    const baseRead = createReadToolDefinition(realWorkDir)
    pi.registerTool({
      ...baseRead,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        let readCallKey = JSON.stringify(['read_err', params.path ?? '', params.offset ?? null, params.limit ?? null])
        try {
          const canonicalRelPath = confinePath(params.path, realWorkDir, { mustExist: true })
          const offsetIsExact =
            params.offset === undefined ||
            (typeof params.offset === 'number' && Number.isInteger(params.offset))
          const limitIsExact =
            params.limit === undefined ||
            (typeof params.limit === 'number' && Number.isInteger(params.limit) && params.limit >= 0)
          const rangeCertain = offsetIsExact && limitIsExact
          const effectiveOffset = rangeCertain ? (params.offset === undefined || params.offset <= 1 ? 1 : params.offset) : (params.offset ?? null)
          const effectiveLimit = rangeCertain ? (params.limit === undefined ? null : params.limit) : (params.limit ?? null)
          readCallKey = JSON.stringify(['read', canonicalRelPath, effectiveOffset, effectiveLimit])

          const result = await baseRead.execute(
            toolCallId,
            { ...params, path: canonicalRelPath },
            signal,
            onUpdate,
            ctx,
          )
          if (pageFilesSet.has(canonicalRelPath)) {
            openedFiles.add(canonicalRelPath)
          }
          recordNonMutatingCall(readCallKey)
          return result
        } catch (error) {
          recordNonMutatingCall(readCallKey)
          throw error
        }
      },
    })

    const baseGrep = createGrepToolDefinition(realWorkDir)
    pi.registerTool({
      ...baseGrep,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        let grepCallKey = JSON.stringify([
          'grep_err',
          params.path ?? '.',
          params.pattern ?? '',
          params.glob ?? null,
          params.ignoreCase ?? null,
          params.literal ?? null,
          params.context ?? null,
          params.limit ?? null,
        ])
        try {
          validateGrepGlob(params.glob)
          const rawPath = params.path === undefined ? '.' : params.path
          const canonicalRelPath = confinePath(rawPath, realWorkDir, { allowDot: true, mustExist: true })
          grepCallKey = JSON.stringify([
            'grep',
            canonicalRelPath,
            params.pattern ?? '',
            params.glob ?? null,
            params.ignoreCase ?? null,
            params.literal ?? null,
            params.context ?? null,
            params.limit ?? null,
          ])
          const result = await baseGrep.execute(
            toolCallId,
            { ...params, path: canonicalRelPath },
            signal,
            onUpdate,
            ctx,
          )
          recordNonMutatingCall(grepCallKey)
          return result
        } catch (error) {
          recordNonMutatingCall(grepCallKey)
          throw error
        }
      },
    })

    const blockRefSchema = { type: ['integer', 'string'] }

    const saveParameters = {
      type: 'object',
      required: ['items'],
      properties: {
        items: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            required: ['path'],
            properties: {
              path: { type: 'string' },
              value: {},
              sources: { type: 'array', items: { type: 'string' } },
              append: { type: 'array', minItems: 1 },
              range: {
                type: 'object',
                required: ['from', 'to'],
                properties: {
                  from: blockRefSchema,
                  to: blockRefSchema,
                  field: { type: 'string' },
                  joins: {
                    type: 'array',
                    description:
                      'Continuation blocks: {block} if block starts no new item; {block, through} if block starts with a tail then a new item; whole: true to confirm.',
                    items: {
                      type: 'object',
                      required: ['block'],
                      properties: {
                        block: blockRefSchema,
                        through: {
                          type: 'string',
                          description: 'Exact end of continuation tail.',
                        },
                        whole: {
                          type: 'boolean',
                          description: 'Confirm bare whole-block join.',
                        },
                      },
                    },
                  },
                  cuts: {
                    type: 'array',
                    description:
                      'Split merged items at before; never use cuts alone if prefix is a URL/DOI or continuation (use joins: [{block, through}]).',
                    items: {
                      type: 'object',
                      required: ['block', 'before'],
                      properties: {
                        block: blockRefSchema,
                        before: {
                          type: 'string',
                          description: 'Exact start of 2nd item.',
                        },
                      },
                    },
                  },
                  exclude: { type: 'array', items: blockRefSchema },
                  keepWhole: {
                    type: 'array',
                    items: blockRefSchema,
                    description: 'Confirm blocks to keep unsplit if a split guard fires.',
                  },
                  number: { enum: ['absent', 'prefix'] },
                  numberField: { type: 'string' },
                  replace: { type: 'boolean' },
                },
              },
            },
          },
        },
      },
    } as unknown as ToolSchema

    pi.registerTool({
      name: 'save',
      label: 'save',
      description: 'Save extracted field values, subtrees, array appends, or block-range expansions to the extraction record.',
      parameters: saveParameters,
      executionMode: 'sequential',
      async execute(toolCallId, params, _signal, _onUpdate, ctx) {
        if (fatalError) throw fatalError
        try {
          const reply = await exchange({
            type: 'tool',
            name: 'save',
            args: params,
          })
          if (reply?.type !== 'tool_result') {
            throw new Error('Invalid FREE tool_result reply')
          }
          if (reply.ok === false) {
            throw new Error(typeof reply.error === 'string' && reply.error ? reply.error : 'save tool failed')
          }
          if (reply.ok !== true) {
            throw new Error('Invalid FREE tool_result ok flag')
          }
          const details =
            reply.details && typeof reply.details === 'object'
              ? (reply.details as Record<string, unknown>)
              : null
          const mutated =
            typeof details?.changed === 'boolean'
              ? details.changed
              : typeof details?.saved !== 'number' || details.saved > 0
          if (mutated) {
            resetRepeatGuard()
            lastMutatingToolCallId = toolCallId
          } else {
            recordNonMutatingCall(JSON.stringify(['save', canonicalJson(params)]), 'failed_save')
          }
          const text = typeof reply.text === 'string' ? reply.text : ''
          return {
            content: [{ type: 'text', text }],
            details: reply.details,
          }
        } catch (error) {
          fatalError = error
          abortSession(ctx)
          throw error
        }
      },
    })

    pi.on('turn_end', async (event, ctx) => {
      if (event.outcome === 'completed' && Array.isArray(event.toolResults) && event.toolResults.length > 0) {
        const assistantBlocks =
          event.message && 'content' in event.message && Array.isArray(event.message.content)
            ? event.message.content
            : []
        const toolCallArgsById = new Map<string, unknown>()
        for (const block of assistantBlocks) {
          if (block && typeof block === 'object' && block.type === 'toolCall' && typeof block.id === 'string') {
            toolCallArgsById.set(block.id, block.arguments)
          }
        }
        const startIdx = lastMutatingToolCallId
          ? event.toolResults.findIndex((r) => r.toolCallId === lastMutatingToolCallId) + 1
          : 0
        for (const result of event.toolResults.slice(startIdx)) {
          if (result.toolName === 'save' && result.isError === true) {
            const rawArgs = typeof result.toolCallId === 'string' ? toolCallArgsById.get(result.toolCallId) : undefined
            recordNonMutatingCall(JSON.stringify(['save_err', canonicalJson(rawArgs ?? null)]), 'failed_save')
          }
        }
      }
      lastMutatingToolCallId = null
      const hadRepeatThisTurn = turnHadNonMutatingRepeat
      turnHadNonMutatingRepeat = false

      if (boundaryStopped || fatalError) return
      try {
        const reply = await exchange({
          type: 'boundary',
          openedFiles: [...openedFiles],
          turnIndex: event.turnIndex,
        })
        if (reply?.type === 'stop') {
          boundaryStopped = true
          abortSession(ctx)
          return
        }
        if (reply?.type !== 'continue') {
          throw new Error('Invalid FREE boundary reply')
        }
        if (
          hadRepeatThisTurn &&
          repeatNonMutatingCount >= 3 &&
          !repeatSteerSent &&
          event.outcome === 'completed' &&
          Array.isArray(event.toolResults) &&
          event.toolResults.length > 0
        ) {
          repeatSteerSent = true
          const steerText =
            lastRepeatKind === 'failed_save'
              ? 'You have repeated the same failed save call without saving new values. Read the last ERROR carefully, fix ONLY the failing argument (e.g. remove a conflicting joins entry), or finish now with a brief final message if no further valid edits remain.'
              : 'You have repeated identical read/grep calls without saving new values. All workspace files are listed in the outline. Leave absent fields unsaved and finish now with a brief final message.'
          await sessionRef?.steer(steerText, undefined, { source: 'extension' })
        }
      } catch (error) {
        fatalError = error
        abortSession(ctx)
      }
    })
  }

  const resourceLoader = new DefaultResourceLoader({
    cwd: realWorkDir,
    agentDir: start.agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [extensionFactory],
    systemPromptOverride: () => start.systemPrompt,
  })
  await resourceLoader.reload()

  const sessionManager = SessionManager.create(realWorkDir, sessionDir)

  const { session } = await createAgentSession({
    cwd: realWorkDir,
    agentDir: start.agentDir,
    model,
    modelRuntime,
    thinkingLevel: 'off',
    noTools: 'builtin',
    tools: ['read', 'grep', 'save'],
    resourceLoader,
    sessionManager,
    settingsManager,
  })
  sessionRef = session

  let lastStopReason: string | undefined
  let lastErrorMessage: string | undefined
  let compactions = 0
  let retries = 0
  session.subscribe((event) => {
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      lastStopReason = event.message.stopReason
      lastErrorMessage = event.message.errorMessage
    } else if (event.type === 'compaction_end' && !event.aborted && event.result) {
      compactions += 1
    } else if (event.type === 'auto_retry_start' || event.type === 'summarization_retry_scheduled') {
      retries += 1
    }
  })

  const buildTelemetry = (): SessionTelemetry => {
    const stats = session.getSessionStats()
    return {
      tokens: { ...stats.tokens },
      assistantMessages: stats.assistantMessages,
      toolCalls: stats.toolCalls,
      compactions,
      retries,
    }
  }

  try {
    try {
      await session.prompt(start.userMessage, { expandPromptTemplates: false })
    } catch (error) {
      if (!(boundaryStopped && isAbortError(error))) {
        throw error
      }
    }

    if (fatalError) {
      throw fatalError
    }
    if (boundaryStopped) {
      return { stopReason: 'boundary', openedFiles: [...openedFiles], telemetry: buildTelemetry() }
    }
    if (lastStopReason === 'error' || lastStopReason === 'aborted') {
      throw new Error(
        redactError(
          lastErrorMessage,
          lastStopReason === 'aborted' ? 'Pi extraction aborted' : 'Pi extraction failed',
        ),
      )
    }
    return {
      stopReason: lastStopReason ?? 'stop',
      openedFiles: [...openedFiles],
      telemetry: buildTelemetry(),
    }
  } finally {
    await session.dispose()
  }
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
    const result = await run(start, async (request) => {
      const id = ++sequence
      send({ ...request, id })
      const reply = await read()
      if (reply?.id !== undefined && reply.id !== id) {
        throw new Error('FREE bridge reply id mismatch')
      }
      if (request.type === 'tool') {
        if (reply?.id !== id) throw new Error('FREE bridge tool_result id mismatch')
        if (reply?.type !== 'tool_result') throw new Error('FREE bridge expected tool_result')
      } else if (request.type === 'boundary') {
        if (reply?.type !== 'continue' && reply?.type !== 'stop') {
          throw new Error('FREE bridge expected continue or stop')
        }
      }
      return reply
    })
    send({ type: 'done', ...result })
  } catch (error) {
    send({ type: 'error', error: redactError(error) })
    process.exitCode = 1
  } finally {
    process.stdin.off('end', disconnected)
    rl.off('close', disconnected)
    await it.return?.()
    rl.close()
    process.stdin.destroy()
  }
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  void main()
}
