import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { ModelConfig } from './connections.ts'

export type Request = { stage: string; system: string; user: string; schema: Record<string, unknown>; max_tokens: number }
type Reply = { text: string; inputTokens: number; outputTokens: number }

class Failure extends Error {}
function reject(code = 'incompatible_schema'): never { throw new Failure(code) }

function object(text: string) {
  if (typeof text !== 'string') reject()
  let value
  try { value = JSON.parse(text) } catch { reject() }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) reject()
  return value
}

// Strip FREE annotations, preserving field names even when they equal annotation keywords.
function plain(value: unknown, codex = false, properties = false): unknown {
  if (Array.isArray(value)) return value.map(v => plain(v, codex))
  if (!value || typeof value !== 'object') return value
  const output = Object.fromEntries(Object.entries(value)
    .filter(([k]) => properties || (k !== 'x-free-type' && k !== 'x-free-hidden'))
    .map(([k, v]) => [k, plain(v, codex, !properties && k === 'properties')]))
  // Codex decoding has no positional tuple keyword. Preserve the exact tuple
  // in the instructions and native reader validation, constrain the item types here.
  if (codex && !properties && Array.isArray(output.prefixItems) && output.items === false) {
    output.items = { anyOf: output.prefixItems }
    delete output.prefixItems
  }
  return output
}

async function http(config: ModelConfig, request: Request, signal?: AbortSignal): Promise<Reply> {
  const { id, apiKey, baseUrl } = config
  if (config.providerId === 'openai' && baseUrl !== 'https://api.openai.com/v1') reject('credential_rejected')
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
    if ([401, 403].includes(response.status)) reject('credential_rejected')
    if (response.status === 429 || response.status >= 500) reject('provider_unavailable')
    if (response.status === 404 || /model.{0,64}(not[_ ]found|does not exist)/i.test(body)) reject('model_not_found')
    reject()
  }
  const body = object(await response.text())
  if (body.model && body.model !== id) reject('model_not_found')
  const choice = body.choices?.[0]
  if (body.choices?.length !== 1 || choice?.finish_reason !== 'stop' || choice.message?.refusal ||
      choice.message?.tool_calls?.length || choice.message?.function_call) reject()
  return { text: choice.message?.content, inputTokens: body.usage?.prompt_tokens, outputTokens: body.usage?.completion_tokens }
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
  try {
    send('initialize', 1, { clientInfo: { name: 'free-desktop', version: '1' },
      capabilities: { experimentalApi: true, requestAttestation: false } })
    for await (const line of lines) {
      signal?.throwIfAborted()
      const { id, method, params: p, result, error } = object(line)
      const issue = error ?? p?.error ?? p?.turn?.error
      if (issue) {
        const info = issue.codexErrorInfo ?? issue.data?.codexErrorInfo
        if (info === 'unauthorized' || id === 3) reject('credential_rejected')
        if (info === 'modelNotFound' || /model.{0,64}(not found|does not exist)/i.test(issue.message)) reject('model_not_found')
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
          if (result?.account?.type !== 'chatgpt') reject('credential_rejected')
          send('thread/start', 4, {
            model, modelProvider: 'openai', allowProviderModelFallback: false, cwd, ephemeral: true, config: { ...restrictions, mcp_servers },
            approvalPolicy: 'never', sandbox: 'read-only', environments: [], selectedCapabilityRoots: [], dynamicTools: [],
            baseInstructions: request.system, developerInstructions: 'Return only the requested JSON. Do not use tools or compact the source.',
          })
        } else if (id === 4) {
          if (result?.model !== model || result.modelProvider !== 'openai' || result.thread?.modelProvider !== 'openai')
            reject('model_not_found')
          if (!result.thread.id || !result.thread.ephemeral || result.instructionSources?.length ||
              result.approvalPolicy !== 'never' || result.sandbox?.type !== 'readOnly' || result.sandbox.networkAccess !== false) reject()
          thread = result.thread.id
          send('turn/start', 5, { threadId: thread, model, effort: 'low', environments: [], outputSchema: plain(request.schema, true),
            input: [{ type: 'text', text: request.user, text_elements: [] }] })
        } else if (id === 5 && result?.turn?.id) turn = result.turn.id
        else reject()
        continue
      }
      if ((thread && p?.threadId && p.threadId !== thread) || (turn && p?.turnId && p.turnId !== turn)) reject()
      if (method === 'model/rerouted') reject('model_not_found')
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
    return reject(child.pid ? 'provider_unavailable' : 'credential_rejected')
  } finally {
    signal?.removeEventListener('abort', kill)
    lines.close()
    child.stdin.destroy()
    kill()
    await closed
  }
}

export async function complete(config: ModelConfig, request: Request, signal?: AbortSignal, executable = ['codex']): Promise<Reply> {
  try {
    signal?.throwIfAborted()
    const { max_tokens } = request
    if (!Number.isSafeInteger(max_tokens) || max_tokens < 1 || max_tokens > config.maxTokens || max_tokens >= config.contextTokens) reject()
    const schema = plain(request.schema) as Request['schema']
    const system = request.system + (request.schema['x-free-hidden'] ? '' : '\nReply JSON schema:\n' + JSON.stringify(schema))
    const body = { ...request, schema, system }
    let reply: Reply
    if (config.providerId === 'codex-cli') {
      if (config.baseUrl !== 'codex://local' || config.apiKey) reject('credential_rejected')
      const cwd = await mkdtemp(join(tmpdir(), 'free-codex-'))
      try { reply = await codex(config.id, body, cwd, executable, signal) }
      finally { await rm(cwd, { force: true, recursive: true, maxRetries: 3 }) }
    } else reply = await http(config, body, signal)
    signal?.throwIfAborted()
    if (!Number.isSafeInteger(reply.inputTokens) || reply.inputTokens < 1 || reply.inputTokens + max_tokens > config.contextTokens ||
        !Number.isSafeInteger(reply.outputTokens) || reply.outputTokens < 0 || reply.outputTokens > max_tokens) reject()
    const result = object(reply.text)
    if (config.apiKey && (reply.text.includes(config.apiKey) || JSON.stringify(result).includes(config.apiKey))) reject()
    if (Array.isArray(schema.required) && schema.required.some(k => !Object.hasOwn(result, k))) reject()
    if (schema.additionalProperties === false && Object.keys(result).some(k => !Object.hasOwn(schema.properties ?? {}, k))) reject()
    return reply
  } catch (error) {
    if (signal?.aborted) reject('cancelled')
    if (error instanceof Failure) throw error
    reject('provider_unavailable')
  }
}

export async function probe(config: ModelConfig, signal?: AbortSignal): Promise<void> {
  const result = await complete(config, {
    stage: 'probe', system: 'Extract the title. Return only the JSON object.', user: 'Title: Atlante',
    schema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false },
    max_tokens: Math.min(config.maxTokens, 1024),
  }, signal)
  const response = object(result.text)
  if (Object.keys(response).length !== 1 || response.title !== 'Atlante') reject()
}
