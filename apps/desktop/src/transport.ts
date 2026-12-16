import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { format } from './format.ts'
import { validateConfig, type ModelConfig } from './connections.ts'

export type Request = { stage: string; system: string; user: string; schema: Record<string, unknown>; max_tokens: number }
type Reply = { text: string; inputTokens: number; outputTokens: number; finish?: 'length' }

class Failure extends Error {
  readonly unbilled: boolean
  constructor(code: string, unbilled = false) {
    super(code)
    this.unbilled = unbilled
  }
}
function reject(code = 'incompatible_schema', unbilled = false): never { throw new Failure(code, unbilled) }
export function isUnbilledFailure(error: unknown): boolean {
  return error instanceof Failure && error.unbilled
}

// Scan JSON strings, including field names, overwritten duplicate fields, and truncated strings.
export function rejectEcho(text: string, key?: string) {
  if (!key) return
  if (text.includes(key)) reject()
  if (text.includes('\\')) {
    for (const [, content] of text.matchAll(/"((?:[^"\\]|\\.)*)(?:"|\\?$)/gs)) {
      if (!content.includes('\\')) continue
      let decoded: string
      try { decoded = JSON.parse('"' + content + '"') }
      catch {
        decoded = content.replace(/\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))/g, (_, hex, esc) =>
          hex ? String.fromCharCode(parseInt(hex, 16))
            : esc === 'b' ? '\b' : esc === 'f' ? '\f' : esc === 'n' ? '\n'
              : esc === 'r' ? '\r' : esc === 't' ? '\t' : esc)
      }
      if (decoded.includes(key)) reject()
    }
  }
}

function object(text: string) {
  if (typeof text !== 'string') reject()
  let value
  try { value = JSON.parse(text) } catch { reject() }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) reject()
  return value
}

async function http(config: ModelConfig, request: Request, signal?: AbortSignal): Promise<Reply> {
  const { id, apiKey, baseUrl } = config
  const { system, user, schema, max_tokens } = request
  const response = await fetch(baseUrl + '/chat/completions', {
    method: 'POST', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json', ...(apiKey && { Authorization: 'Bearer ' + apiKey }) },
    body: JSON.stringify({
      model: id, messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      ...(config.providerId === 'openai' ? { max_completion_tokens: max_tokens, store: false } : { max_tokens, temperature: 0 }),
      response_format: { type: 'json_schema', json_schema: { name: 'reply', strict: true, schema } },
    }),
  })
  if (!response.ok) {
    const body = await response.text()
    if ([401, 403].includes(response.status)) reject('credential_rejected', true)
    if (response.status === 429) reject('provider_unavailable', true)
    if (response.status >= 500) reject('provider_unavailable')
    if (response.status === 404) reject('model_not_found', true)
    if (/model.{0,64}(not[_ ]found|does not exist)/i.test(body)) reject('model_not_found')
    reject()
  }
  const body = object(await response.text())
  if (body.model && body.model !== id) reject('model_not_found')
  const choice = body.choices?.[0]
  const finish = choice?.finish_reason
  if (body.choices?.length !== 1 || (finish !== 'stop' && finish !== 'length') || choice.message?.refusal ||
      choice.message?.tool_calls?.length || choice.message?.function_call) reject()
  const inputTokens = body.usage?.prompt_tokens, outputTokens = body.usage?.completion_tokens
  if (finish === 'length')
    return { text: typeof choice.message?.content === 'string' ? choice.message.content : '', inputTokens, outputTokens, finish: 'length' }
  return { text: choice.message?.content, inputTokens, outputTokens }
}

const disabled = [
  'apps', 'browser_use', 'browser_use_external', 'code_mode', 'code_mode_host', 'computer_use', 'context_management',
  'hooks', 'image_generation', 'in_app_local_automation', 'memories', 'multi_agent', 'multi_agent_v2', 'plugins',
  'remote_plugin', 'remote_control', 'shell_snapshot', 'shell_tool', 'skill_mcp_dependency_install', 'tool_suggest', 'unified_exec',
]
const restrictions = {
  model_provider: 'openai', model_providers: {}, web_search: 'disabled', 'tools.web_search': false, mcp_servers: {}, notify: [],
  'features.skip_host_skill_discovery': true, project_doc_max_bytes: 0, model_auto_compact_token_limit: 1_000_000_000,
  'analytics.enabled': false, 'otel.exporter': 'none', 'otel.trace_exporter': 'none', 'otel.log_user_prompt': false,
  'history.persistence': 'none', ...Object.fromEntries(disabled.map(k => ['features.' + k, false])),
}
const args = ['app-server', '--stdio', ...Object.entries(restrictions).flatMap(([k, v]) => ['-c', k + '=' + JSON.stringify(v)])]
const inherited = ['PATH', 'SystemRoot', 'WINDIR', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA',
  'TMP', 'TEMP', 'TMPDIR', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'LANG', 'LC_ALL']

async function codex(model: string, request: Request, cwd: string, executable: string[], signal?: AbortSignal): Promise<Reply> {
  signal?.throwIfAborted()
  const env = Object.fromEntries(inherited.map(k => [k, process.env[k]]))
  const child = spawn(executable[0], [...executable.slice(1), ...args], { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  const kill = () => { if (child.exitCode === null && !child.killed) child.kill('SIGKILL') }
  signal?.addEventListener('abort', kill, { once: true })
  child.once('error', () => lines.close())
  child.stdin.on('error', kill)
  const send = (method: string, id?: number, params?: unknown) =>
    child.stdin.write(JSON.stringify({ method, id, params }) + '\n')
  let mcp_servers = {}
  let waiting = 1, thread = '', turn = '', text = '', inputTokens = -1, outputTokens = -1
  let submitted = false
  try {
    send('initialize', 1, { clientInfo: { name: 'free-desktop', version: '1' },
      capabilities: { experimentalApi: true, requestAttestation: false } })
    for await (const line of lines) {
      signal?.throwIfAborted()
      const { id, method, params: p, result, error } = object(line)
      const issue = error ?? p?.error ?? p?.turn?.error
      if (issue) {
        const info = issue.codexErrorInfo ?? issue.data?.codexErrorInfo
        if (info === 'unauthorized' || id === 3) reject('credential_rejected', !submitted)
        if (info === 'modelNotFound' || /model.{0,64}(not found|does not exist)/i.test(issue.message)) reject('model_not_found', !submitted)
        if (info === 'badRequest' || /schema|format/i.test(issue.message)) reject()
        reject('provider_unavailable')
      }
      if (id != null) {
        if (method || id !== waiting++) reject()
        if (id === 1) {
          send('initialized')
          send('config/read', 2, { cwd, includeLayers: false })
        } else if (id === 2) {
          // Check the CLI's effective destination before sending any extraction content.
          const c = result?.config
          if (!c || (c.model_provider ?? 'openai') !== 'openai' || c.openai_base_url || c.model_providers?.openai ||
              (c.chatgpt_base_url && !/^https:\/\/chatgpt\.com\/backend-api\/?$/.test(c.chatgpt_base_url))) reject('provider_unavailable')
          mcp_servers = Object.fromEntries(Object.keys(c.mcp_servers ?? {}).map(id => [id, {enabled: false}]))
          send('account/read', 3, { refreshToken: false })
        } else if (id === 3) {
          if (result?.account?.type !== 'chatgpt') reject('credential_rejected', true)
          send('thread/start', 4, {
            model, modelProvider: 'openai', allowProviderModelFallback: false, cwd, ephemeral: true, config: { ...restrictions, mcp_servers },
            approvalPolicy: 'never', sandbox: 'read-only', environments: [], selectedCapabilityRoots: [], dynamicTools: [],
            baseInstructions: request.system, developerInstructions: 'Return only the requested JSON. Do not use tools or compact the source.',
          })
        } else if (id === 4) {
          if (result?.model !== model || result.modelProvider !== 'openai' || result.thread?.modelProvider !== 'openai')
            reject('model_not_found', true)
          if (!result.thread.id || !result.thread.ephemeral || result.instructionSources?.length ||
              result.approvalPolicy !== 'never' || result.sandbox?.type !== 'readOnly' || result.sandbox.networkAccess !== false) reject()
          thread = result.thread.id
          submitted = true
          send('turn/start', 5, { threadId: thread, model, effort: 'low', environments: [], outputSchema: request.schema,
            input: [{ type: 'text', text: request.user, text_elements: [] }] })
        } else if (id === 5 && result?.turn?.id) turn = result.turn.id
        else reject()
        continue
      }
      if ((thread && p?.threadId && p.threadId !== thread) || (turn && p?.turnId && p.turnId !== turn)) reject()
      if (method === 'model/rerouted') reject('model_not_found', !submitted)
      if (method === 'thread/compacted' || method === 'hook/started' || method === 'mcpServer/startupStatus/updated') reject()
      if (method === 'item/started' || method === 'item/completed') {
        if (!['userMessage', 'agentMessage', 'reasoning'].includes(p?.item?.type)) reject()
        if (method === 'item/completed' && p.item.type === 'agentMessage' && (!p.item.phase || p.item.phase === 'final_answer')) text = p.item.text
      } else if (method === 'thread/tokenUsage/updated') {
        inputTokens = p.tokenUsage?.total?.inputTokens
        outputTokens = p.tokenUsage?.total?.outputTokens
      } else if (method === 'turn/completed') {
        if (!turn || p.threadId !== thread || p.turn?.id !== turn || p.turn.status !== 'completed') reject()
        return { text, inputTokens, outputTokens }
      }
    }
    return child.pid ? reject('provider_unavailable') : reject('credential_rejected', true)
  } finally {
    signal?.removeEventListener('abort', kill)
    lines.close()
    child.stdin.destroy()
    kill()
    await closed
  }
}

export type CodexModelInfo = {
  id: string
  label: string
  isDefault: boolean
}
export type CodexCatalogStatus = 'ready' | 'not_installed' | 'unauthenticated' | 'error'
export type CodexCatalogResult = {
  status: CodexCatalogStatus
  models: CodexModelInfo[]
}

export async function listCodexModels(signal?: AbortSignal, executable = ['codex']): Promise<CodexCatalogResult> {
  if (signal?.aborted) reject('cancelled')
  if (!executable.length || !executable[0]) return { status: 'not_installed', models: [] }
  const cwd = await mkdtemp(join(tmpdir(), 'free-codex-'))
  try {
    if (signal?.aborted) reject('cancelled')
    const timeout = AbortSignal.timeout(15_000)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    const env = Object.fromEntries(inherited.map(k => [k, process.env[k]]))
    const child = spawn(executable[0], [...executable.slice(1), ...args], {
      cwd,
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
    let spawnError: NodeJS.ErrnoException | undefined
    const kill = () => { if (child.exitCode === null && !child.killed) child.kill('SIGKILL') }
    const onAbort = () => {
      kill()
      lines.close()
    }
    combined.addEventListener('abort', onAbort, { once: true })
    child.once('error', error => {
      spawnError = error as NodeJS.ErrnoException
      lines.close()
    })
    child.stdin.on('error', kill)
    const send = (method: string, id?: number, params?: unknown) =>
      child.stdin.write(JSON.stringify({ method, id, params }) + '\n')
    let waiting = 1
    let pages = 0
    const models: CodexModelInfo[] = []
    const seenIds = new Set<string>()
    const seenCursors = new Set<string>()
    try {
      send('initialize', 1, {
        clientInfo: { name: 'free-desktop', version: '1' },
        capabilities: { experimentalApi: true, requestAttestation: false },
      })
      for await (const line of lines) {
        if (signal?.aborted) reject('cancelled')
        if (timeout.aborted) return { status: 'error', models: [] }
        let msg: Record<string, any>
        try { msg = object(line) }
        catch { return { status: 'error', models: [] } }
        const { id, method, result, error } = msg
        if (error) {
          const info = error.codexErrorInfo ?? error.data?.codexErrorInfo
          if (info === 'unauthorized' || (id === 2 && waiting === 2)) {
            return { status: 'unauthenticated', models: [] }
          }
          return { status: 'error', models: [] }
        }
        if (id == null) {
          if (typeof method !== 'string') return { status: 'error', models: [] }
          continue
        }
        if (method != null || id !== waiting++) return { status: 'error', models: [] }
        if (id === 1) {
          send('initialized')
          send('account/read', 2, { refreshToken: false })
        } else if (id === 2) {
          if (result?.account?.type !== 'chatgpt') return { status: 'unauthenticated', models: [] }
          pages = 1
          send('model/list', 3, { includeHidden: false, limit: 100, cursor: null })
        } else {
          if (!Array.isArray(result?.data)) return { status: 'error', models: [] }
          for (const entry of result.data) {
            if (!entry || typeof entry !== 'object') continue
            if (entry.hidden === true) continue
            const modelId = typeof entry.model === 'string' ? entry.model : entry.id
            if (typeof modelId !== 'string' || !/^[\w][\w.:-]{0,121}$/.test(modelId)) continue
            if (Array.isArray(entry.supportedReasoningEfforts) &&
                !entry.supportedReasoningEfforts.some((o: any) => o?.reasoningEffort === 'low')) continue
            if (seenIds.has(modelId)) continue
            seenIds.add(modelId)
            const label =
              (typeof entry.displayName === 'string' && entry.displayName.trim()) ||
              (typeof entry.name === 'string' && entry.name.trim()) ||
              modelId
            models.push({ id: modelId, label, isDefault: entry.isDefault === true })
          }
          const cursor = result.nextCursor
          if (cursor == null) return { status: 'ready', models }
          if (typeof cursor !== 'string' || !cursor || seenCursors.has(cursor) || pages >= 100) {
            return { status: 'error', models: [] }
          }
          seenCursors.add(cursor)
          pages += 1
          send('model/list', waiting, { includeHidden: false, limit: 100, cursor })
        }
      }
      child.stdin.destroy()
      kill()
      await closed
      if (signal?.aborted) reject('cancelled')
      if (timeout.aborted) return { status: 'error', models: [] }
      if (spawnError?.code === 'ENOENT') return { status: 'not_installed', models: [] }
      return { status: 'error', models: [] }
    } catch (error) {
      if (signal?.aborted) reject('cancelled')
      if (error instanceof Failure && error.message === 'cancelled') throw error
      child.stdin.destroy()
      kill()
      await closed
      if (spawnError?.code === 'ENOENT') return { status: 'not_installed', models: [] }
      return { status: 'error', models: [] }
    } finally {
      combined.removeEventListener('abort', onAbort)
      lines.close()
      child.stdin.destroy()
      kill()
      await closed
    }
  } finally {
    await rm(cwd, { force: true, recursive: true, maxRetries: 3 })
  }
}

export async function complete(config: ModelConfig, request: Request, signal?: AbortSignal, executable = ['codex']): Promise<Reply> {
  config = { ...config }
  validateConfig(config)
  // Keep the exact native constraints in the prompt and the Python validator.
  const schema = format(request.schema)
  const decoding = format(schema, true)
  try {
    signal?.throwIfAborted()
    const { max_tokens } = request
    if (!Number.isSafeInteger(max_tokens) || max_tokens < 1 || max_tokens > config.maxTokens || max_tokens >= config.contextTokens) reject()
    const system = request.system + (request.schema['x-free-hidden'] ? '' : '\nReply JSON schema:\n' + JSON.stringify(schema))
    const body = { ...request, schema: decoding, system }
    let reply: Reply
    if (config.providerId === 'codex-cli') {
      const cwd = await mkdtemp(join(tmpdir(), 'free-codex-'))
      try { reply = await codex(config.id, body, cwd, executable, signal) }
      finally { await rm(cwd, { force: true, recursive: true, maxRetries: 3 }) }
    } else reply = await http(config, body, signal)
    signal?.throwIfAborted()
    if (!Number.isSafeInteger(reply.inputTokens) || reply.inputTokens < 1 || reply.inputTokens + max_tokens > config.contextTokens ||
        !Number.isSafeInteger(reply.outputTokens) || reply.outputTokens < 0 || reply.outputTokens > max_tokens) reject()
    if (reply.finish === 'length') {
      rejectEcho(reply.text, config.apiKey)
      if (request.stage === 'probe' || request.stage === 'chat' || request.stage === 'schema') reject()
      return { text: '', inputTokens: reply.inputTokens, outputTokens: reply.outputTokens, finish: 'length' }
    }
    const result = object(reply.text)
    rejectEcho(reply.text, config.apiKey)
    if (Array.isArray(schema.required) && schema.required.some(k => !Object.hasOwn(result, k))) reject()
    if (schema.additionalProperties === false && Object.keys(result).some(k => !Object.hasOwn(schema.properties ?? {}, k))) reject()
    return reply
  } catch (error) {
    if (signal?.aborted) reject('cancelled')
    if (error instanceof Failure) throw error
    reject('provider_unavailable')
  }
}
