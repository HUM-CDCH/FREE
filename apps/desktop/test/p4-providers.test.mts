import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Connections,
  type ModelConfig,
  type Target,
} from '../src/connections.ts'
import { Engine } from '../src/engine.ts'
import { render } from '../src/export.ts'
import { Reviews } from '../src/reviews.ts'
import {
  checkClaudeAuthStatus,
  complete,
  isUnbilledFailure,
  listHttpModels,
  probeProviderConnection,
  resetTransportCapabilityCaches,
} from '../src/transport.ts'
import { start as startWorker } from '../src/worker.ts'
import { Workspace } from '../src/workspace.ts'
import { definition, fixture } from './archive.mts'

const SIMPLE_SCHEMA = {
  type: 'object',
  properties: { title: { type: 'string', 'x-free-type': 'string' } },
  required: ['title'],
  additionalProperties: false,
}

const SIMPLE_REQ = {
  stage: 'record' as const,
  system: 'Extract the title.',
  user: 'Title: Atlante',
  schema: SIMPLE_SCHEMA,
  max_tokens: 256,
}

async function startHttpServer(
  t: { after: (fn: () => void | Promise<void>) => void },
  handler: (req: IncomingMessage, res: ServerResponse, bodyText: string) => void | Promise<void>,
): Promise<string> {
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    await handler(req, res, body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const addr = server.address() as { port: number }
  return `http://127.0.0.1:${addr.port}`
}

function makeFakeClaudeCli(t: { after: (fn: () => void) => void }, scriptBody: string): [string, string] {
  const dir = mkdtempSync(join(tmpdir(), 'free-fake-claude-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const scriptPath = join(dir, 'fake-claude.mjs')
  writeFileSync(scriptPath, scriptBody, 'utf8')
  return [process.execPath, scriptPath]
}

test('Ollama: /api/tags listing, anonymous keyless ignores OLLAMA_API_KEY, /api/chat with truncate:false & format, and keyed Authorization', async (t) => {
  resetTransportCapabilityCaches()
  const seen: Array<{ method: string; url: string; auth: string | undefined; body: unknown }> = []
  const baseUrl = await startHttpServer(t, (req, res, bodyText) => {
    const parsed = bodyText ? JSON.parse(bodyText) : null
    seen.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization, body: parsed })
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ models: [{ name: 'qwen3:32b' }, { name: 'llama3.3:70b' }] }))
      return
    }
    if (req.url === '/api/chat') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          model: parsed.model,
          done: true,
          message: { role: 'assistant', content: JSON.stringify({ title: 'Atlante' }) },
          done_reason: 'stop',
          prompt_eval_count: 42,
          eval_count: 11,
        }),
      )
      return
    }
    res.writeHead(404)
    res.end()
  })

  const prevEnv = process.env.OLLAMA_API_KEY
  process.env.OLLAMA_API_KEY = 'env-key-must-never-be-sent'
  t.after(() => {
    if (prevEnv === undefined) delete process.env.OLLAMA_API_KEY
    else process.env.OLLAMA_API_KEY = prevEnv
  })

  // 1) Keyless listing & completion must NEVER send OLLAMA_API_KEY from environment.
  const listed = await listHttpModels({ providerId: 'ollama', baseUrl })
  assert.deepEqual(listed, [{ id: 'llama3.3:70b' }, { id: 'qwen3:32b' }])
  assert.equal(seen[0]!.url, '/api/tags')
  assert.equal(seen[0]!.auth, undefined, 'keyless Ollama MUST ignore process.env.OLLAMA_API_KEY')

  const reply = await complete(
    {
      providerId: 'ollama',
      id: 'qwen3:32b',
      baseUrl,
      contextTokens: 128_000,
      maxTokens: 32_768,
    },
    SIMPLE_REQ,
  )
  assert.equal(reply.text, JSON.stringify({ title: 'Atlante' }))
  assert.equal(reply.inputTokens, 42)
  assert.equal(reply.outputTokens, 11)
  const chatReq = seen[1]!
  assert.equal(chatReq.url, '/api/chat')
  assert.equal(chatReq.auth, undefined)
  const payload = chatReq.body as Record<string, any>
  assert.equal(payload.stream, false)
  assert.equal(payload.truncate, false)
  assert.equal(payload.format?.type, 'object')

  // 2) Keyed Ollama sends Bearer token.
  const key = 'ollama-local-token-xyz'
  await complete(
    {
      providerId: 'ollama',
      id: 'qwen3:32b',
      baseUrl,
      contextTokens: 128_000,
      maxTokens: 32_768,
      apiKey: key,
    },
    SIMPLE_REQ,
  )
  assert.equal(seen[2]!.auth, `Bearer ${key}`)
})

test('Anthropic: fixed host enforcement, paginated /v1/models, forced structured_reply tool_use, and prompt-only fallback on 400 tool rejection', async (t) => {
  resetTransportCapabilityCaches()
  const apiKey = 'sk-ant-test-secret-123456'
  // Custom baseUrl MUST be rejected before any network call.
  await assert.rejects(
    () =>
      listHttpModels({
        providerId: 'anthropic',
        baseUrl: 'https://evil.example.org/v1',
        apiKey,
      }),
    /invalid_connection/,
  )

  const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = []
  let rejectToolsOnce = false
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const headers = Object.fromEntries(new Headers(init?.headers).entries())
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
    calls.push({ url, headers, body })

    if (url.startsWith('https://api.anthropic.com/v1/models')) {
      const parsedUrl = new URL(url)
      if (!parsedUrl.searchParams.get('after_id')) {
        return new Response(
          JSON.stringify({ data: [{ id: 'claude-sonnet-4-5' }], has_more: true, last_id: 'claude-sonnet-4-5' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({ data: [{ id: 'claude-haiku-4-5' }], has_more: false }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    if (url === 'https://api.anthropic.com/v1/messages') {
      if (rejectToolsOnce && body.tools) {
        rejectToolsOnce = false
        return new Response(
          JSON.stringify({ error: { type: 'invalid_request_error', message: 'tools not supported for this model' } }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        )
      }
      if (body.tools) {
        return new Response(
          JSON.stringify({
            stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 'tu_1', name: 'structured_reply', input: { title: 'Atlante' } }],
            usage: { input_tokens: 80, cache_read_input_tokens: 10, output_tokens: 15 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '```json\n{"title":"Fallback"}\n```' }],
          usage: { input_tokens: 90, output_tokens: 18 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response('unexpected', { status: 500 })
  }) as typeof fetch
  t.after(() => {
    globalThis.fetch = origFetch
  })

  // 1) Paginated models listing with x-api-key + anthropic-version headers.
  const models = await listHttpModels({ providerId: 'anthropic', apiKey })
  assert.deepEqual(models, [{ id: 'claude-haiku-4-5' }, { id: 'claude-sonnet-4-5' }])
  assert.equal(calls[0]!.headers['x-api-key'], apiKey)
  assert.equal(calls[0]!.headers['anthropic-version'], '2023-06-01')
  assert.ok(calls[1]!.url.includes('after_id=claude-sonnet-4-5'))

  // 2) Forced structured_reply tool_use path.
  const cfg: ModelConfig = {
    providerId: 'anthropic',
    id: 'claude-sonnet-4-5',
    baseUrl: 'https://api.anthropic.com/v1',
    contextTokens: 200_000,
    maxTokens: 64_000,
    apiKey,
  }
  const structured = await complete(cfg, SIMPLE_REQ)
  assert.equal(structured.text, JSON.stringify({ title: 'Atlante' }))
  assert.equal(structured.inputTokens, 90)
  assert.equal(structured.outputTokens, 15)
  assert.equal(calls[2]!.body.tool_choice.name, 'structured_reply')

  // 3) Prompt-only fallback when Anthropic rejects tools with HTTP 400.
  rejectToolsOnce = true
  const fallback = await complete({ ...cfg, id: 'claude-legacy-fallback' }, SIMPLE_REQ)
  assert.equal(fallback.text, JSON.stringify({ title: 'Fallback' }))
  assert.equal(calls.length, 5)
  assert.equal(calls[4]!.body.tools, undefined)
})

test('Google Gemini: fixed host, strict model-ID rejecting / and .., x-goog-api-key header only (never query string), paginated models, and generateContent + fallback', async (t) => {
  resetTransportCapabilityCaches()
  const apiKey = 'AIzaSyTestGoogleKey999'

  // Strict model-ID validation rejects / and .. before any network call.
  for (const badId of ['models/gemini-2.5-pro', 'gemini..bad', 'gemini/../../secret']) {
    await assert.rejects(
      () =>
        complete(
          {
            providerId: 'google',
            id: badId,
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
            contextTokens: 1_048_576,
            maxTokens: 65_536,
            apiKey,
          },
          SIMPLE_REQ,
        ),
      /invalid_connection/,
    )
  }

  // Custom host MUST be rejected.
  await assert.rejects(
    () =>
      listHttpModels({
        providerId: 'google',
        baseUrl: 'https://proxy.example.org/v1beta',
        apiKey,
      }),
    /invalid_connection/,
  )

  const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = []
  let rejectStructuredOnce = false
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const headers = Object.fromEntries(new Headers(init?.headers).entries())
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
    calls.push({ url, headers, body })

    // Key MUST NEVER appear in URL query string!
    assert.equal(url.includes(apiKey), false, 'Google API key must NEVER be passed in URL query string')
    assert.equal(headers['x-goog-api-key'], apiKey)

    if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/models')) {
      if (url.endsWith(':generateContent')) {
        if (rejectStructuredOnce && body.generationConfig?.responseJsonSchema) {
          rejectStructuredOnce = false
          return new Response(
            JSON.stringify({ error: { message: 'json_schema is not supported for this model' } }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                finishReason: 'STOP',
                content: { parts: [{ text: JSON.stringify({ title: 'Atlante' }) }] },
              },
            ],
            usageMetadata: { promptTokenCount: 65, candidatesTokenCount: 12 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      const parsed = new URL(url)
      if (!parsed.searchParams.get('pageToken')) {
        return new Response(
          JSON.stringify({
            models: [{ name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] }],
            nextPageToken: 'page-2',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          models: [
            { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response('unexpected', { status: 500 })
  }) as typeof fetch
  t.after(() => {
    globalThis.fetch = origFetch
  })

  const listed = await listHttpModels({ providerId: 'google', apiKey })
  assert.deepEqual(listed, [{ id: 'gemini-2.5-flash' }, { id: 'gemini-2.5-pro' }])
  assert.ok(calls[1]!.url.includes('pageToken=page-2'))

  const cfg: ModelConfig = {
    providerId: 'google',
    id: 'gemini-2.5-pro',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    contextTokens: 1_048_576,
    maxTokens: 65_536,
    apiKey,
  }
  const res = await complete(cfg, SIMPLE_REQ)
  assert.equal(res.text, JSON.stringify({ title: 'Atlante' }))
  assert.equal(res.inputTokens, 65)
  assert.equal(res.outputTokens, 12)
  assert.equal(
    calls[2]!.url,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent',
  )
  assert.equal(calls[2]!.body.generationConfig.responseMimeType, 'application/json')
  assert.ok(calls[2]!.body.generationConfig.responseJsonSchema)

  rejectStructuredOnce = true
  const fallback = await complete({ ...cfg, id: 'gemini-2.0-flash-lite' }, SIMPLE_REQ)
  assert.equal(fallback.text, JSON.stringify({ title: 'Atlante' }))
  assert.equal(calls[4]!.body.generationConfig.responseJsonSchema, undefined)
})

test('vLLM: chat_template_kwargs enable_thinking:false, NuExtract template-generation single-user temperature:0.2 via suggestSchema, and post-submission timeout is unknown-outcome (not unbilled)', async (t) => {
  resetTransportCapabilityCaches()
  const bodies: any[] = []
  let hangMode = false
  const baseUrl = await startHttpServer(t, (req, res, bodyText) => {
    if (hangMode) return // intentionally hang to trigger per-call timeout
    const payload = bodyText ? JSON.parse(bodyText) : null
    bodies.push({ url: req.url, payload })
    if (req.url === '/v1/chat/completions') {
      const content =
        payload.messages?.length === 1 && payload.temperature === 0.2
          ? JSON.stringify({ _description: 'One article record.', title: 'string', year: 'integer' })
          : JSON.stringify({ title: 'Atlante' })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          model: payload.model,
          choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 55, completion_tokens: 19 },
        }),
      )
      return
    }
    res.writeHead(404)
    res.end()
  })

  // 1) Standard vLLM call sends chat_template_kwargs: { enable_thinking: false }.
  const std = await complete(
    {
      providerId: 'vllm',
      id: 'Qwen/Qwen3-32B',
      baseUrl: baseUrl + '/v1',
      contextTokens: 128_000,
      maxTokens: 32_768,
    },
    SIMPLE_REQ,
  )
  assert.equal(std.text, JSON.stringify({ title: 'Atlante' }))
  assert.deepEqual(bodies[0]!.payload.chat_template_kwargs, { enable_thinking: false })

  // 2) NuExtract via Workspace generateSchema sends single user message with temperature: 0.2 and NO system/response_format.
  const { q, lib, file } = fixture(t)
  const p = lib.create('NuExtract Test')
  const src = await lib.importPDF(p.id, file)
  const conns = new Connections(q, 'p4-nuextract', async () => {
    throw Error('missing')
  })
  const nuConn = await conns.add({
    provider: 'vllm',
    model: 'numind/NuExtract3-FP8',
    baseUrl: baseUrl + '/v1',
  })
  conns.assign({ schema: nuConn.id })
  const ws = new Workspace(
    q,
    lib,
    conns,
    new Engine(q, lib, async () => { throw Error('unused') }),
    new Reviews(q),
    async () => {},
    render,
    async () => ({ ready: true }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    complete,
  )
  const suggested = (await ws.call('generateSchema', {
    operationId: randomUUID(),
    projectId: p.id,
    sourceRevisionIds: [src.id],
    expectedTarget: nuConn,
  })) as any
  assert.ok(suggested.definition.schemaNodes.some((n: any) => n.name === 'title'))
  const nuPayload = bodies[1]!.payload
  assert.equal(nuPayload.messages.length, 1)
  assert.equal(nuPayload.messages[0].role, 'user')
  assert.equal(nuPayload.temperature, 0.2)
  assert.equal(nuPayload.response_format, undefined)
  assert.deepEqual(nuPayload.chat_template_kwargs, { mode: 'template-generation', enable_thinking: false })

  // 3) Per-call HTTP timeout after submission MUST be classified as unknown-outcome (isUnbilledFailure === false).
  hangMode = true
  let timeoutErr: unknown
  try {
    await complete(
      {
        providerId: 'vllm',
        id: 'Qwen/Qwen3-32B',
        baseUrl: baseUrl + '/v1',
        contextTokens: 128_000,
        maxTokens: 32_768,
      },
      { ...SIMPLE_REQ, timeoutMs: 120 },
    )
  } catch (err) {
    timeoutErr = err
  }
  assert.ok(timeoutErr instanceof Error)
  assert.equal(timeoutErr.message, 'provider_unavailable')
  assert.equal(isUnbilledFailure(timeoutErr), false, 'post-submission HTTP timeout MUST NOT be classified as unbilled')
})

test('Claude Code CLI: auth status sanitization, stripped env allowlist, empty temp cwd, stdin prompt, hard fail on permission_denials & num_turns > 1, and claudeAccountPin mismatch', async (t) => {
  const modeFileDir = mkdtempSync(join(tmpdir(), 'free-claude-mode-'))
  t.after(() => rmSync(modeFileDir, { recursive: true, force: true }))
  const capturePath = join(modeFileDir, 'capture.json')
  const modePath = join(modeFileDir, 'mode.txt')
  writeFileSync(modePath, 'ok', 'utf8')

  const fakeClaude = makeFakeClaudeCli(
    t,
    `
import { readFileSync, writeFileSync, readdirSync } from 'node:fs'
const args = process.argv.slice(2)
const mode = readFileSync(${JSON.stringify(modePath)}, 'utf8').trim()
if (args[0] === 'auth' && args[1] === 'status') {
  const org = mode === 'account_changed' ? 'org-OTHER' : 'org-ORIGINAL'
  process.stdout.write(JSON.stringify({
    loggedIn: mode !== 'logged_out',
    authMethod: 'oauth',
    email: 'private-researcher@university.example',
    orgId: org,
    projectsDirectory: 'C:\\\\Users\\\\private\\\\claude-projects',
  }))
  process.exit(0)
}
let stdinText = ''
for await (const c of process.stdin) stdinText += c
writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
  args,
  cwd: process.cwd(),
  cwdEntries: readdirSync(process.cwd()),
  stdinText,
  leakedKeys: {
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? null,
    ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL ?? null,
    ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN ?? null,
    CLAUDE_CODE_USE_BEDROCK: process.env.CLAUDE_CODE_USE_BEDROCK ?? null,
    CLAUDE_CODE_USE_VERTEX: process.env.CLAUDE_CODE_USE_VERTEX ?? null,
  },
}))
if (mode === 'permission_denial') {
  process.stdout.write(JSON.stringify({
    type: 'result',
    is_error: false,
    num_turns: 1,
    permission_denials: [{ tool_name: 'Read', tool_use_id: '1' }],
    result: JSON.stringify({ title: 'ShouldReject' }),
    usage: { input_tokens: 40, output_tokens: 10 },
  }))
  process.exit(0)
}
if (mode === 'multi_turn') {
  process.stdout.write(JSON.stringify({
    type: 'result',
    is_error: false,
    num_turns: 2,
    permission_denials: [],
    result: JSON.stringify({ title: 'ShouldReject' }),
    usage: { input_tokens: 40, output_tokens: 10 },
  }))
  process.exit(0)
}
process.stdout.write(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  num_turns: 1,
  permission_denials: [],
  result: JSON.stringify({ title: 'Atlante' }),
  usage: { input_tokens: 45, cache_read_input_tokens: 5, output_tokens: 14 },
}))
`,
  )

  // Pollute parent env with Anthropic/Bedrock/Vertex variables to prove strict env scrubbing.
  const envBackup: Record<string, string | undefined> = {}
  for (const k of [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
  ]) {
    envBackup[k] = process.env[k]
    process.env[k] = 'MUST_NOT_LEAK_' + k
  }
  t.after(() => {
    for (const [k, v] of Object.entries(envBackup)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  // 1) Auth status returns fingerprint and NEVER exposes email/org/host paths.
  const auth = await checkClaudeAuthStatus(undefined, fakeClaude)
  assert.equal(auth.state, 'authenticated')
  assert.match(auth.accountFingerprint ?? '', /^[a-f0-9]{64}$/)
  const serializedAuth = JSON.stringify(auth)
  assert.equal(serializedAuth.includes('private-researcher'), false)
  assert.equal(serializedAuth.includes('org-ORIGINAL'), false)
  assert.equal(serializedAuth.includes('claude-projects'), false)

  // 2) Successful completion enforces all isolation flags, empty temp cwd, stdin prompt, and stripped env!
  const pin = { fingerprint: undefined as string | undefined }
  const cfg: ModelConfig = {
    providerId: 'claude-code',
    id: 'sonnet',
    baseUrl: 'claude://local',
    contextTokens: 200_000,
    maxTokens: 64_000,
    claudeAccountPin: pin,
  }
  const reply = await complete(cfg, SIMPLE_REQ, undefined, undefined, undefined, fakeClaude)
  assert.equal(reply.text, JSON.stringify({ title: 'Atlante' }))
  assert.equal(reply.inputTokens, 50)
  assert.equal(reply.outputTokens, 14)
  assert.equal(pin.fingerprint, auth.accountFingerprint, 'first call pins account fingerprint in memory')

  const captured = JSON.parse(await import('node:fs').then((fs) => fs.readFileSync(capturePath, 'utf8')))
  assert.deepEqual(captured.cwdEntries, [], 'Claude Code subprocess cwd MUST be an empty temp directory')
  assert.ok(captured.stdinText.includes('Title: Atlante'), 'prompt MUST be sent on stdin, never argv')
  assert.equal(captured.args.join(' ').includes('Title: Atlante'), false)
  for (const requiredFlag of [
    '-p',
    '--output-format',
    'json',
    '--tools',
    '--permission-mode',
    'dontAsk',
    '--permission-prompts',
    'none',
    '--no-session-persistence',
    '--setting-sources',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--no-chrome',
  ]) {
    assert.ok(captured.args.includes(requiredFlag), `missing required isolation flag ${requiredFlag}`)
  }
  assert.deepEqual(captured.leakedKeys, {
    ANTHROPIC_API_KEY: null,
    ANTHROPIC_BASE_URL: null,
    ANTHROPIC_AUTH_TOKEN: null,
    CLAUDE_CODE_USE_BEDROCK: null,
    CLAUDE_CODE_USE_VERTEX: null,
  })

  // 3) Hard failure on permission_denials.
  writeFileSync(modePath, 'permission_denial', 'utf8')
  await assert.rejects(
    () => complete(cfg, SIMPLE_REQ, undefined, undefined, undefined, fakeClaude),
    /incompatible_schema/,
  )

  // 4) Hard failure on num_turns > 1.
  writeFileSync(modePath, 'multi_turn', 'utf8')
  await assert.rejects(
    () => complete(cfg, SIMPLE_REQ, undefined, undefined, undefined, fakeClaude),
    /incompatible_schema/,
  )

  // 5) Account switch detected by claudeAccountPin aborts BEFORE running billable call!
  writeFileSync(modePath, 'account_changed', 'utf8')
  await assert.rejects(
    () => complete(cfg, SIMPLE_REQ, undefined, undefined, undefined, fakeClaude),
    /connection_changed/,
  )

  // 6) Logged-out Claude CLI fails closed with credential_rejected (unbilled).
  writeFileSync(modePath, 'logged_out', 'utf8')
  let loggedOutErr: unknown
  try {
    await complete({ ...cfg, claudeAccountPin: {} }, SIMPLE_REQ, undefined, undefined, undefined, fakeClaude)
  } catch (err) {
    loggedOutErr = err
  }
  assert.equal((loggedOutErr as Error)?.message, 'credential_rejected')
  assert.equal(isUnbilledFailure(loggedOutErr), true)

  // 7) probeProviderConnection returns Studio ProbeResult with static models when authenticated.
  writeFileSync(modePath, 'ok', 'utf8')
  const probeOk = await probeProviderConnection({ provider: 'claude-code', claudeExecutable: fakeClaude })
  assert.equal(probeOk.status, 'connected')
  assert.ok(probeOk.catalog.some((m) => m.id === 'sonnet'))
  assert.ok(probeOk.catalog.some((m) => m.id === 'opus'))
})

test('Connections.applyProviderConfig: free rename preserves key & pins, provider change rejected, baseUrl change drops key, removedKeys works on managed provider, locked keychain fails closed, and Codex/Claude epochs are independent', async (t) => {
  const { q } = fixture(t)
  const keyring = new Map<string, string>()
  let locked = false
  const conns = new Connections(q, 'p4-apply-profile', async (_svc, account) => ({
    async getPassword() {
      if (locked) throw Error('keychain locked')
      return keyring.get(account) ?? null
    },
    async setPassword(v: string) {
      if (locked) throw Error('keychain locked')
      keyring.set(account, v)
    },
    async deleteCredential() {
      if (locked) throw Error('keychain locked')
      return keyring.delete(account)
    },
  }))

  // Independent Codex vs Claude auth epochs.
  assert.equal(conns.getCodexAuthEpoch(), 0)
  assert.equal(conns.getClaudeAuthEpoch(), 0)
  assert.equal(conns.bumpCodexAuthEpoch(), 1)
  assert.equal(conns.getClaudeAuthEpoch(), 0)
  assert.equal(conns.bumpClaudeAuthEpoch(), 1)
  assert.equal(conns.getCodexAuthEpoch(), 1)

  const idOpenAi = randomUUID()
  const idCompat = randomUUID()
  const secretOpenAi = 'sk-openai-remembered-abc123'
  const secretCompat = 'sk-compat-remembered-xyz789'

  // 1) Initial apply with 2 connections + 4 routes.
  const res1 = await conns.applyProviderConfig({
    connections: [
      { id: idOpenAi, name: 'OpenAI Primary', provider: 'openai', baseUrl: 'https://api.openai.com/v1', hasKey: true },
      { id: idCompat, name: 'Lab Gateway', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:8001/v1', hasKey: true },
    ],
    routes: {
      interaction: { connectionId: idOpenAi, modelId: 'gpt-4.1' },
      schemaSuggestion: null,
      fields: { connectionId: idCompat, modelId: 'qwen-32k' },
      reasoning: { connectionId: idOpenAi, modelId: 'gpt-5' },
    },
    keys: [
      { connectionId: idOpenAi, key: secretOpenAi, remember: true },
      { connectionId: idCompat, key: secretCompat, remember: true },
    ],
    removedKeys: [],
  })
  assert.equal(res1.connections.length, 2)
  assert.equal(keyring.size, 2)
  assert.equal(conns.keyStates()[idOpenAi]?.hasKey, true)
  assert.equal(conns.keyStates()[idOpenAi]?.credential, 'remembered')

  // 2) Free rename preserves keychain entry untouched and reports NO changedConnectionIds!
  const keysBeforeRename = new Map(keyring)
  const resRename = await conns.applyProviderConfig({
    connections: [
      { id: idOpenAi, name: 'OpenAI Renamed', provider: 'openai', baseUrl: 'https://api.openai.com/v1', hasKey: true },
      { id: idCompat, name: 'Lab Gateway Renamed', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:8001/v1', hasKey: true },
    ],
    routes: {
      interaction: { connectionId: idOpenAi, modelId: 'gpt-4.1' },
      schemaSuggestion: null,
      fields: { connectionId: idCompat, modelId: 'qwen-32k' },
      reasoning: { connectionId: idOpenAi, modelId: 'gpt-5' },
    },
    keys: [],
    removedKeys: [],
  })
  assert.deepEqual(resRename.changedConnectionIds, [])
  assert.deepEqual([...keyring.entries()], [...keysBeforeRename.entries()])
  assert.equal(resRename.connections.find((c) => c.id === idOpenAi)?.name, 'OpenAI Renamed')

  // 3) Provider change on existing ID MUST be rejected!
  await assert.rejects(
    () =>
      conns.applyProviderConfig({
        connections: [
          { id: idOpenAi, name: 'OpenAI Renamed', provider: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', hasKey: true },
          { id: idCompat, name: 'Lab Gateway Renamed', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:8001/v1', hasKey: true },
        ],
        routes: {},
        keys: [],
        removedKeys: [],
      }),
    /invalid_connection/,
  )

  // 4) Secret pasted in connection name MUST be rejected with secret_in_message!
  await assert.rejects(
    () =>
      conns.applyProviderConfig({
        connections: [
          { id: idOpenAi, name: `Bad ${secretOpenAi}`, provider: 'openai', baseUrl: 'https://api.openai.com/v1', hasKey: true },
        ],
        routes: {},
        keys: [],
        removedKeys: [],
      }),
    /secret_in_message/,
  )

  // 5) Locked keychain fails closed BEFORE mutating SQLite active connections or routes!
  locked = true
  const idNew = randomUUID()
  await assert.rejects(
    () =>
      conns.applyProviderConfig({
        connections: [
          { id: idOpenAi, name: 'Should Not Commit', provider: 'openai', baseUrl: 'https://api.openai.com/v1', hasKey: true },
          { id: idNew, name: 'Anthropic New', provider: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', hasKey: true },
        ],
        routes: { interaction: { connectionId: idNew, modelId: 'claude-sonnet-4-5' } },
        keys: [{ connectionId: idNew, key: 'sk-ant-locked-fail', remember: true }],
        removedKeys: [],
      }),
    /keyring_unavailable/,
  )
  locked = false
  assert.equal(conns.listConnections().find((c) => c.id === idOpenAi)?.name, 'OpenAI Renamed', 'SQLite must remain untouched on locked keychain')
  assert.equal(conns.listConnections().some((c) => c.id === idNew), false)

  // 6) Changing baseUrl on openai-compatible drops old keychain credential AND marks changedConnectionIds;
  //    removing key on managed OpenAI deletes its keychain credential and leaves keyStates.hasKey = false!
  const resRebase = await conns.applyProviderConfig({
    connections: [
      { id: idOpenAi, name: 'OpenAI Renamed', provider: 'openai', baseUrl: 'https://api.openai.com/v1', hasKey: true },
      { id: idCompat, name: 'Lab Gateway Moved', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:9002/v1', hasKey: true },
    ],
    routes: {
      fields: { connectionId: idCompat, modelId: 'qwen-32k' },
    },
    keys: [],
    removedKeys: [idOpenAi],
  })
  assert.ok(resRebase.changedConnectionIds.includes(idCompat))
  assert.ok(resRebase.changedConnectionIds.includes(idOpenAi))
  assert.equal(keyring.size, 0, 'both old remembered credentials must be deleted from keychain')
  assert.equal(conns.keyStates()[idOpenAi]?.hasKey, false)
  assert.equal(conns.keyStates()[idCompat]?.hasKey, false)
})

test('Dual-role (fields + reasoning) worker dispatch, Engine replayKeyVersion 2 vs 3, pin eviction, consent, and atomic providerConfig* + claudeAuthStatus IPCs', async (t) => {
  const ollamaUrl = await startHttpServer(t, (req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ models: [{ name: 'qwen3:32b' }, { name: 'qwen3:72b' }] }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  const fakeClaude = makeFakeClaudeCli(
    t,
    `
process.stdout.write(JSON.stringify({
  loggedIn: true,
  authMethod: 'oauth',
  email: 'secret@lab.example',
  orgId: 'org-secret',
  projectsDirectory: 'C:\\\\secret\\\\claude',
}))
`,
  )

  const { q, lib, file } = fixture(t)
  const keyring = new Map<string, string>()
  const conns = new Connections(q, 'p4-workspace-profile', async (_svc, account) => ({
    async getPassword() { return keyring.get(account) ?? null },
    async setPassword(v: string) { keyring.set(account, v) },
    async deleteCredential() { return keyring.delete(account) },
  }))
  const startedJobs: any[] = []
  const engine = new Engine(
    q,
    lib,
    async (job) => {
      startedJobs.push(job)
      return {
        finished: Promise.resolve().then(() =>
          q.publish(
            job,
            1,
            { answers: {}, snapshot: { records: [{ title: 'Dual' }], values: [], coverage: { processingComplete: true } } },
            true,
          ),
        ),
        control() {},
      }
    },
    () => conns.getCodexAuthEpoch(),
    () => conns.getClaudeAuthEpoch(),
  )
  const ws = new Workspace(
    q,
    lib,
    conns,
    engine,
    new Reviews(q),
    async () => {},
    render,
    async () => ({ ready: true }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    complete,
    listHttpModels,
    fakeClaude,
  )

  // 1) claudeAuthStatus returns sanitized status with ZERO PII/host paths.
  const claudeStatus = (await ws.call('claudeAuthStatus', {})) as any
  assert.equal(claudeStatus.state, 'authenticated')
  assert.equal(JSON.stringify(claudeStatus).includes('secret@lab.example'), false)
  assert.equal(JSON.stringify(claudeStatus).includes('org-secret'), false)
  assert.equal(JSON.stringify(claudeStatus).includes('C:\\secret'), false)

  // 2) providerConfigLoad returns all 8 providers and Studio load contract.
  const loaded0 = (await ws.call('providerConfigLoad', {})) as any
  assert.equal(loaded0.providers.length, 8)
  assert.deepEqual(
    loaded0.providers.map((p: any) => p.kind),
    ['ollama', 'openai', 'anthropic', 'google', 'codex-cli', 'claude-code', 'openai-compatible', 'vllm'],
  )
  assert.equal(loaded0.claudeCodeStatus?.state, 'authenticated')

  // 3) providerConfigApply saves two connections (Ollama for fields + OpenAI for reasoning/interaction) + extractionSettings + ocrModel!
  const idOllama = randomUUID()
  const idOpenAi = randomUUID()
  const openaiKey = 'sk-p4-dual-role-key-999'
  const applied = (await ws.call('providerConfigApply', {
    config: {
      connections: [
        { id: idOllama, name: 'Local Ollama', provider: 'ollama', baseUrl: ollamaUrl, hasKey: false },
        { id: idOpenAi, name: 'Hosted OpenAI', provider: 'openai', baseUrl: 'https://api.openai.com/v1', hasKey: true },
      ],
      routes: {
        interaction: { connectionId: idOpenAi, modelId: 'gpt-4.1' },
        schemaSuggestion: null,
      },
      extractionModels: {},
      ingestionModels: { ocr: 'granite_docling_v2_2b', layout: 'heron_101' },
      extractionSettings: {
        article: { context: 'full', reading: 'source_spans', document_overflow: 'batches', batches_version: 2 },
        catalog: { unified: { input_tokens: 40_000, output_tokens: 4_000 } },
      },
    },
    extractionRoutes: {
      fields: { connectionId: idOllama, modelId: 'qwen3:32b' },
      reasoning: { connectionId: idOpenAi, modelId: 'gpt-5' },
    },
    keys: [{ connectionId: idOpenAi, key: openaiKey, remember: true }],
    removedKeys: [],
  })) as any
  assert.equal(applied.connections.length, 2)
  assert.equal(applied.ingestionModels.ocr, 'granite_docling_v2_2b')
  assert.equal(applied.extractionSettings.catalog?.unified?.input_tokens, 40_000)

  // Verify persisted via providerConfigLoad (never returns raw key!).
  const loaded1 = (await ws.call('providerConfigLoad', {})) as any
  assert.equal(JSON.stringify(loaded1).includes(openaiKey), false, 'providerConfigLoad MUST NEVER return raw API keys')
  assert.equal(loaded1.ocrModel, 'granite_docling_v2_2b')
  assert.equal(loaded1.extractionRoutes.fields?.connectionId, idOllama)
  assert.equal(loaded1.extractionRoutes.reasoning?.connectionId, idOpenAi)
  assert.ok(loaded1.config.extractionModels.fields.length <= 128)
  assert.ok(loaded1.config.extractionModels.reasoning.length <= 128)

  // 4) providerConfigProbe: works with keyless Ollama, AND fails closed if useStoredKey: true submits edited baseUrl!
  const probeOllama = (await ws.call('providerConfigProbe', {
    connection: { id: idOllama, name: 'Local Ollama', provider: 'ollama', baseUrl: ollamaUrl, hasKey: false },
  })) as any
  assert.equal(probeOllama.status, 'connected')
  assert.deepEqual(
    probeOllama.catalog.map((m: any) => m.id),
    ['qwen3:32b', 'qwen3:72b'],
  )

  await assert.rejects(
    () =>
      ws.call('providerConfigProbe', {
        connection: {
          id: idOpenAi,
          name: 'Hosted OpenAI',
          provider: 'openai-compatible',
          baseUrl: 'https://attacker.example/v1',
          hasKey: true,
        },
        useStoredKey: true,
      }),
    /connection_changed/,
    'useStoredKey: true MUST refuse to send stored key to a different provider/baseUrl',
  )

  // 5) providerConfigApply rejects unsupported Article non-source_spans settings & oversized Catalog budgets!
  for (const badArticle of [
    { reading: 'source_batch' },
    { context: 'bounded', context_tokens: 16384 },
    { grounding: 'off' },
  ]) {
    await assert.rejects(
      () =>
        ws.call('providerConfigApply', {
          config: {
            ...loaded1.config,
            extractionSettings: { article: badArticle },
          },
          keys: [],
          removedKeys: [],
        }),
      /selection_invalid/,
    )
  }
  await assert.rejects(
    () =>
      ws.call('providerConfigApply', {
        config: {
          ...loaded1.config,
          extractionSettings: { catalog: { unified: { input_tokens: 200_000 } } },
        },
        keys: [],
        removedKeys: [],
      }),
    /selection_invalid/,
  )

  // 6) Dual-role Engine admission -> replayKeyVersion === 3 + reasoningTarget persisted,
  //    while single-target admission -> replayKeyVersion === 2 + no reasoningTarget!
  const proj = (await ws.call('createProject', { name: 'Dual Target Study' })) as any
  const src = (await ws.call('importPDF', { projectId: proj.id, path: file, ocr: false })) as any
  const rev = (await ws.call('initializeSchemaRevision', {
    projectId: proj.id,
    name: 'Template',
    origin: 'researcher-edit',
    summary: 'init',
    definition,
  })) as any
  const fieldsTarget = conns.routeTarget('fields')!
  const reasoningTarget = conns.routeTarget('reasoning')!

  // Dual-role consent: omitting reasoningTarget while a distinct reasoning route is configured MUST fail closed!
  await assert.rejects(
    () =>
      ws.call('admit', {
        request: randomUUID(),
        sourceIds: [src.id],
        projectId: proj.id,
        schemaId: rev.id,
        mode: 'single',
        target: fieldsTarget,
      }),
    /connection_changed/,
  )
  // Passing a mismatched reasoningTarget MUST also fail closed!
  await assert.rejects(
    () =>
      ws.call('admit', {
        request: randomUUID(),
        sourceIds: [src.id],
        projectId: proj.id,
        schemaId: rev.id,
        mode: 'single',
        target: fieldsTarget,
        reasoningTarget: { ...reasoningTarget, model: 'wrong-model' },
      }),
    /connection_changed/,
  )

  const dualJobIds = (await ws.call('admit', {
    request: randomUUID(),
    sourceIds: [src.id],
    projectId: proj.id,
    schemaId: rev.id,
    mode: 'single',
    target: fieldsTarget,
    reasoningTarget,
  })) as string[]
  const dualJob = q.get(dualJobIds[0]!)
  assert.equal(dualJob.inputs.replayKeyVersion, 3)
  assert.equal(dualJob.inputs.target.id, fieldsTarget.id)
  assert.equal(dualJob.inputs.reasoningTarget.id, reasoningTarget.id)

  // Now clear the distinct reasoning route via providerConfigApply -> single-target admission gets replayKeyVersion === 2!
  await ws.call('providerConfigApply', {
    config: {
      ...loaded1.config,
      extractionModels: { fields: loaded1.config.extractionModels.fields },
    },
    keys: [],
    removedKeys: [],
  })
  assert.equal(conns.routeTarget('reasoning'), undefined, 'omitting extractionModels.reasoning MUST clear distinct reasoning route')

  const singleJobIds = (await ws.call('admit', {
    request: randomUUID(),
    sourceIds: [src.id],
    projectId: proj.id,
    schemaId: rev.id,
    mode: 'single',
    target: fieldsTarget,
  })) as string[]
  await engine.idle()
  const singleJob = q.get(singleJobIds[0]!)
  assert.equal(singleJob.inputs.replayKeyVersion, 2)
  assert.equal(singleJob.inputs.reasoningTarget, undefined)

  // 7) worker.ts dispatches pending call role: 'fields' vs role: 'reasoning' to separate authorize(role) configs!
  const workerDir = mkdtempSync(join(tmpdir(), 'free-worker-dual-'))
  t.after(() => rmSync(workerDir, { recursive: true, force: true }))
  const fakeReader = join(workerDir, 'fake-reader.mjs')
  const keyFields = 'a'.repeat(64)
  const keyReasoning = 'b'.repeat(64)
  writeFileSync(
    fakeReader,
    `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
let gen = ''
const seenAnswers = {}
for await (const line of rl) {
  const msg = JSON.parse(line)
  if (msg.inputs) {
    gen = msg.inputs.generation
    process.stdout.write(JSON.stringify({
      snapshot: { records: [], values: [], coverage: { sourceGeneration: gen, processingComplete: false } },
      pending: [
        { key: ${JSON.stringify(keyFields)}, role: 'fields', stage: 'record', system: 's', user: 'u1', schema: ${JSON.stringify(SIMPLE_SCHEMA)}, max_tokens: 64 },
        { key: ${JSON.stringify(keyReasoning)}, role: 'reasoning', stage: 'verify', system: 's', user: 'u2', schema: ${JSON.stringify(SIMPLE_SCHEMA)}, max_tokens: 64 },
      ],
      done: false,
    }) + '\\n')
  } else {
    Object.assign(seenAnswers, msg)
    if (seenAnswers[${JSON.stringify(keyFields)}] && !seenAnswers[${JSON.stringify(keyReasoning)}]) {
      process.stdout.write(JSON.stringify({
        snapshot: { records: [], values: [], coverage: { sourceGeneration: gen, processingComplete: false } },
        pending: [
          { key: ${JSON.stringify(keyReasoning)}, role: 'reasoning', stage: 'verify', system: 's', user: 'u2', schema: ${JSON.stringify(SIMPLE_SCHEMA)}, max_tokens: 64 },
        ],
        done: false,
      }) + '\\n')
    } else {
      process.stdout.write(JSON.stringify({
        snapshot: { records: [{ title: 'Done' }], values: [], coverage: { sourceGeneration: gen, processingComplete: true } },
        pending: [],
        done: true,
      }) + '\\n')
    }
  }
}
`,
    'utf8',
  )
  const fieldsCfg: ModelConfig = {
    providerId: 'ollama',
    id: 'qwen3:32b',
    baseUrl: ollamaUrl,
    contextTokens: 128_000,
    maxTokens: 32_768,
  }
  const reasoningCfg: ModelConfig = {
    providerId: 'openai',
    id: 'gpt-5',
    baseUrl: 'https://api.openai.com/v1',
    contextTokens: 400_000,
    maxTokens: 32_768,
    apiKey: openaiKey,
  }
  const dispatched: Array<{ role: string; providerId: string; modelId: string; user: string }> = []
  const wFix = fixture(t)
  const wProj = wFix.lib.create('Worker Dual')
  const wSrc = await wFix.lib.importPDF(wProj.id, wFix.file)
  wFix.q.admit(randomUUID(), {
    projectId: wProj.id,
    sourceRevisionId: wSrc.id,
    documentId: wSrc.documentId,
    schemaRevisionId: randomUUID(),
    selectionId: randomUUID(),
    generation: wSrc.generation,
    incompletePages: [],
    schema: definition,
    strategy: 'ARTICLE',
    model: 'qwen3:32b',
    mode: 'single',
    target: fieldsTarget as Target,
    reasoningTarget: reasoningTarget as Target,
  })
  const claimed = wFix.q.claim()!
  const child = spawn(process.execPath, [fakeReader], { stdio: ['pipe', 'pipe', 'pipe'] })
  const run = startWorker(
    wFix.q,
    claimed,
    wSrc,
    async (role) => {
      const cfg = role === 'reasoning' ? reasoningCfg : fieldsCfg
      return async (req) => {
        dispatched.push({ role: role ?? 'fields', providerId: cfg.providerId, modelId: cfg.id, user: req.user })
        return { text: JSON.stringify({ title: 'Ok' }), inputTokens: 10, outputTokens: 5 }
      }
    },
    child,
    () => {},
  )
  await run.finished
  assert.deepEqual(dispatched, [
    { role: 'fields', providerId: 'ollama', modelId: 'qwen3:32b', user: 'u1' },
    { role: 'reasoning', providerId: 'openai', modelId: 'gpt-5', user: 'u2' },
  ])
})
