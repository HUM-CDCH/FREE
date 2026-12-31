import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { backup, migrate, restore } from '../src/archive.ts'
import {
  Connections,
  connectionKeyringAccount,
  connectionKeyringAccountV2,
  validateConfig,
  type ModelConfig,
  type ProviderKind,
  type Target,
} from '../src/connections.ts'
import { Library } from '../src/library.ts'
import { probe } from '../src/probe.ts'
import { canonicalizeProviderBaseUrl, sameCompatBaseUrl } from '../src/provider-url.ts'
import { Queue, fingerprint } from '../src/queue.ts'
import { Engine, computeBatchSelectionDigest } from '../src/engine.ts'
import { render } from '../src/export.ts'
import { Reviews } from '../src/reviews.ts'
import {
  checkClaudeAuthStatus,
  classifyHttp4xxError,
  complete,
  isExplicitAnthropicToolUnsupported,
  isExplicitGoogleStructuredUnsupported,
  isExplicitOllamaStructuredUnsupported,
  isUnbilledFailure,
  listHttpModels,
  probeProviderConnection,
  readBoundedText,
  resetTransportCapabilityCaches,
  tokenize,
} from '../src/transport.ts'
import { SchemaAssistant } from '../src/schema-assistant.ts'
import { start as startWorker } from '../src/worker.ts'
import { Workspace } from '../src/workspace.ts'
import { definition, fixture, legacyFixture } from './archive.mts'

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

test('NuExtract uses native template generation for direct and chat edits', async t => {
  const target: Target = {
    id: randomUUID(), provider: 'vllm', model: 'numind/NuExtract3-FP8', baseUrl: 'https://example.invalid/v1',
    credential: 'none', contextTokens: 32_768, maxTokens: 8192,
  }
  const interaction = { ...target, id: randomUUID(), model: 'general' }
  const bodies: any[] = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(String(init.body))
    bodies.push(body)
    const result = body.model === interaction.model
      ? { intent: 'edit', focus: null }
      : { template: { _description: 'Article', title: 'string', year: 'integer' }, fieldDescriptions: [] }
    return Response.json({
      choices: [{ message: { role: 'assistant', content: JSON.stringify(result) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 120, completion_tokens: 40 },
    })
  })
  const assistant = new SchemaAssistant({
    documentMarkdown: () => ({ markdown: 'Title: Atlas, year 2000' }),
    loadExtraction: () => { throw Error('unused') },
    resolveTarget: role => role === 'schema' ? target : role === 'chat' ? interaction : undefined,
    loadConnection: async t => ({
      id: t.model, providerId: t.provider, baseUrl: t.baseUrl, contextTokens: t.contextTokens, maxTokens: t.maxTokens,
    }),
  })
  for (const direct of [true, false]) {
    const result = await assistant.editSchema({
      projectId: randomUUID(), activeSourceRevisionId: randomUUID(), currentSchema: definition,
      instruction: 'Add year', operationId: randomUUID(), direct,
    })
    assert.equal(result.status, 'proposed')
    const payload = bodies.at(-1)
    assert.equal(payload.model, target.model)
    assert.deepEqual(payload.messages.map((item: any) => item.role), ['user'])
    assert.match(payload.messages[0].content, /Add year/)
    assert.match(payload.messages[0].content, /year 2000/)
    assert.equal(payload.max_tokens, 8192)
    assert.equal(payload.temperature, 0.2)
    assert.deepEqual(payload.chat_template_kwargs, { mode: 'template-generation', enable_thinking: false })
    assert.equal(payload.response_format, undefined)
  }
  assert.deepEqual(bodies.map(body => body.model), [target.model, interaction.model, target.model])
})

test('NuExtract jobs saved before native fields preserve the original probe, tokenizer and completion', async t => {
  resetTransportCapabilityCaches()
  const config: ModelConfig = {
    providerId: 'vllm', id: 'nuMind/NuExtract3-FP8', baseUrl: 'https://example.invalid/v1',
    contextTokens: 32_768, maxTokens: 8192, legacyNuExtract: true,
  }
  const sent: any[] = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const body = JSON.parse(String(init.body))
    sent.push(body)
    if (String(url).endsWith('/tokenize')) return Response.json({ count: 40, max_model_len: 32_768 })
    const check = body.response_format?.json_schema.schema.properties.check?.enum?.[0]
    return Response.json({
      choices: [{ message: { content: JSON.stringify({ title: 'Atlante', check }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 40, completion_tokens: 18 },
    })
  })
  await probe(config)
  await tokenize(config, { ...SIMPLE_REQ, probe: false }, new AbortController().signal)
  await complete(config, SIMPLE_REQ)
  assert.equal(sent.length, 3)
  for (const body of sent) {
    assert.equal(body.messages.length, 2)
    assert.equal(body.chat_template_kwargs.template, undefined)
  }
  assert.deepEqual(sent[1].messages, sent[2].messages)
  assert.equal(sent[2].response_format.type, 'json_schema')
})

test('NuExtract preflight runs a native field probe with a fresh challenge and rejects a replay', async t => {
  const config: ModelConfig = {
    providerId: 'vllm', id: 'nuMind/NuExtract3-FP8', baseUrl: 'https://example.invalid/v1',
    contextTokens: 32_768, maxTokens: 8192,
  }
  const sent: any[] = []
  let first: string | undefined
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(String(init.body))
    sent.push(body)
    first ??= /Check: ([0-9a-f]{32})/.exec(body.messages[0].content)?.[1]
    return Response.json({
      choices: [{ message: { content: JSON.stringify({ title: 'Atlante', check: first }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 48, completion_tokens: 40 },
    })
  })
  await probe(config)
  await assert.rejects(probe(config), /incompatible_schema/)
  assert.equal(sent.length, 2)
  assert.notEqual(sent[0].messages[0].content, sent[1].messages[0].content)
  for (const body of sent) {
    assert.equal(body.response_format, undefined)
    assert.equal(body.messages.length, 1)
    assert.equal(body.messages[0].role, 'user')
    assert.match(body.messages[0].content, /^Title: Atlante\nCheck: [0-9a-f]{32}$/)
    assert.deepEqual(JSON.parse(body.chat_template_kwargs.template), {
      title: 'verbatim-string', check: 'verbatim-string',
    })
  }
})

test('NuExtract uses the same native fields template for counting and dispatch, with no generic retry', async t => {
  const config: ModelConfig = {
    providerId: 'vllm', id: 'nuMind/NuExtract3-FP8', baseUrl: 'https://example.invalid/v1',
    contextTokens: 32_768, maxTokens: 8192,
  }
  const request = {
    ...SIMPLE_REQ,
    schema: {
      type: 'object', additionalProperties: false, required: ['items', 'quote', 'date', 'category'],
      properties: {
        items: { type: 'array', items: SIMPLE_SCHEMA },
        quote: { type: ['string', 'null'] },
        date: { type: ['string', 'null'], 'x-free-type': 'date' },
        category: { type: ['string', 'null'], enum: ['A', 'B', null] },
      },
    },
  }
  const sent: any[] = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    sent.push(JSON.parse(String(init.body)))
    if (String(url).endsWith('/tokenize')) return Response.json({ count: 40, max_model_len: 32_768 })
    return Response.json({
      choices: [{ message: { role: 'assistant', content: JSON.stringify({ items: [], quote: null, date: null, category: 'A' }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 40, completion_tokens: 18 },
    })
  })
  const signal = new AbortController().signal
  await tokenize(config, { ...request, probe: false }, signal)
  await complete(config, request)
  const [count, body] = sent
  assert.equal(count.add_generation_prompt, true)
  assert.equal(body.temperature, 0)
  assert.equal(body.max_tokens, request.max_tokens)
  assert.deepEqual(count.messages, body.messages)
  assert.deepEqual(body.messages, [{ role: 'user', content: request.user }])
  assert.deepEqual(count.chat_template_kwargs, body.chat_template_kwargs)
  assert.equal(body.chat_template_kwargs.instructions, request.system)
  assert.equal(body.chat_template_kwargs.enable_thinking, false)
  assert.deepEqual(JSON.parse(body.chat_template_kwargs.template), {
    items: [{ title: 'string' }], quote: 'verbatim-string', date: 'verbatim-string', category: ['A', 'B'],
  })
  assert.equal(body.response_format, undefined)
  const invalid = { ...SIMPLE_SCHEMA, properties: { title: { type: 'string', enum: ['A'] } } }
  await assert.rejects(complete(config, { ...request, schema: invalid }), err =>
    err instanceof Error && err.message === 'incompatible_schema' && isUnbilledFailure(err))
  await assert.rejects(complete({ ...config, verifyBeforeDispatchSync() { throw Error('connection_changed') } }, request), /connection_changed/)
  assert.equal(sent.length, 2)
})

test('NuExtract can read fields only alongside an explicitly chosen instruction model', async t => {
  const { q } = fixture(t)
  const conns = new Connections(q, 'native-roles', async () => { throw Error('unused') })
  const baseUrl = 'https://example.invalid/v1'
  const native = await conns.add({ provider: 'vllm', model: 'NuMind/NuExtract3-FP8', baseUrl })
  const revision = conns.getConfigRevision()
  assert.throws(() => conns.assign({ extract: native.id }), /reasoning_model_required/)
  assert.equal(conns.getConfigRevision(), revision)
  assert.equal(conns.effectiveRouteTarget('fields'), undefined)
  const fields = { connectionId: native.id, modelId: native.model }
  const apply = (reasoning: typeof fields | null) => conns.applyProviderConfig({
    expectedConfigRevision: revision,
    connections: [{ id: native.id, name: 'Lab', provider: 'vllm', baseUrl, hasKey: false }],
    keys: [], removedKeys: [],
    routes: { interaction: null, schemaSuggestion: null, fields, reasoning },
  })
  await assert.rejects(apply(null), /reasoning_model_required/)
  await assert.rejects(apply(fields), /reasoning_model_required/)
  assert.equal(conns.getConfigRevision(), revision)
  await apply({ connectionId: native.id, modelId: 'instruction-model' })
  assert.equal(conns.effectiveRouteTarget('fields')?.model, native.model)
  assert.equal(conns.effectiveRouteTarget('reasoning')?.model, 'instruction-model')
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
if (args.includes('stream-json') && args.includes('--verbose') && args.includes('--include-partial-messages')) {
  const delta = value => ({ type: 'stream_event', event: { type: 'content_block_delta', delta: value } })
  const events = [
    { type: 'system', subtype: 'init', tools: [], mcp_servers: [] },
    { type: 'rate_limit_event' },
    delta({ type: 'text_delta', text: '' }),
    delta({ type: 'thinking_delta', thinking: 'ragionamento' }),
    delta({ type: 'text_delta', text: '{"title":"At' }),
    delta({ type: 'input_json_delta', partial_json: 'lante"}' }),
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Not the final result' }] } },
  ]
  if (mode === 'tool') events.push({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }] } })
  if (mode === 'duplicate') events.push({ type: 'result', subtype: 'success', result: 'another result' })
  process.stdout.write(events.map(value => JSON.stringify(value)).join('\\r\\n') + '\\r\\n')
  if (mode === 'unfinished') process.exit(0)
}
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
  let chunks = 0
  const reply = await complete(cfg, { ...SIMPLE_REQ, onProviderData: () => { chunks++ } },
    undefined, undefined, undefined, fakeClaude)
  assert.equal(chunks, 4, 'only the three non-empty model deltas and final result extend the extraction clock')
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
    'stream-json',
    '--verbose',
    '--include-partial-messages',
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

  // Extraction streams must end in exactly one result, without tools. Non-extraction calls keep JSON mode.
  for (const mode of ['tool', 'duplicate', 'unfinished', 'permission_denial', 'multi_turn']) {
    writeFileSync(modePath, mode, 'utf8')
    await assert.rejects(() => complete(cfg, { ...SIMPLE_REQ, onProviderData() {} },
      undefined, undefined, undefined, fakeClaude), mode === 'unfinished' ? /provider_unavailable/ : /incompatible_schema/)
  }
  writeFileSync(modePath, 'ok', 'utf8')
  await complete(cfg, SIMPLE_REQ, undefined, undefined, undefined, fakeClaude)
  const plain = JSON.parse(readFileSync(capturePath, 'utf8')).args
  assert.equal(plain[plain.indexOf('--output-format') + 1], 'json')
  assert.ok(!plain.includes('--include-partial-messages'))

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
    expectedConfigRevision: conns.getConfigRevision(),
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
    expectedConfigRevision: conns.getConfigRevision(),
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
        expectedConfigRevision: conns.getConfigRevision(),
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
        expectedConfigRevision: conns.getConfigRevision(),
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
        expectedConfigRevision: conns.getConfigRevision(),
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
    expectedConfigRevision: conns.getConfigRevision(),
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
    undefined, // operationTimeoutMs
    undefined, // projectParsedDocument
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
    expectedConfigRevision: conns.getConfigRevision(),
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

  // Article preferences use the same coherent combinations as the Web editor.
  for (const article of [
    { context: 'bounded', context_tokens: 16384, overlap_passages: 1, grouping: 'structural' },
    { grounding: 'off' }, { rendering: 'structured' }, { grounding: 'quoted', evidence_policy: 'schema' },
    { grounding: 'spans', grounding_overflow: 'windows' }, loaded1.config.extractionSettings.article,
  ]) {
    await ws.call('providerConfigApply', {
      expectedConfigRevision: conns.getConfigRevision(),
      config: { ...loaded1.config, extractionSettings: { ...loaded1.config.extractionSettings, article } },
      keys: [], removedKeys: [],
    })
  }
  for (const badArticle of [
    { reading: 'source_batch' },
    { context: 'full', overlap_passages: 1 },
    { grounding: 'off', grounding_overflow: 'windows' },
  ]) {
    await assert.rejects(
      () =>
        ws.call('providerConfigApply', {
          expectedConfigRevision: conns.getConfigRevision(),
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
        expectedConfigRevision: conns.getConfigRevision(),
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

  // Now clear the distinct reasoning route via providerConfigApply -> single-target admission ALSO gets replayKeyVersion === 3 (P4-16)!
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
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
  assert.equal(singleJob.inputs.replayKeyVersion, 3)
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

// ---------------------------------------------------------------------------
// Round 1 Codex Review Regression Tests (P4-1..P4-6, P4-9..P4-17, P4-19, P4-20)
// ---------------------------------------------------------------------------

test('P4-4 & P4-11 & P4-19: Claude stdin-only argv, oversized HTTP unknown-outcome, and strict Google/Anthropic fallback classifiers', async (t) => {
  resetTransportCapabilityCaches()

  // --- P4-4: Claude Code sends dynamic system prompt, schema, and user text strictly over stdin (never argv) ---
  const dir = mkdtempSync(join(tmpdir(), 'free-p4-r1-claude-argv-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dumpPath = join(dir, 'claude-invocation.json')
  const scriptPath = join(dir, 'fake-claude.mjs')
  writeFileSync(
    scriptPath,
    `
import { readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args[0] === 'auth' && args[1] === 'status') {
  process.stdout.write(JSON.stringify({ loggedIn: true, email: 'alice@example.org', orgId: 'org-1', authMethod: 'oauth' }))
  process.exit(0)
}
const stdin = readFileSync(0, 'utf8')
writeFileSync(${JSON.stringify(dumpPath)}, JSON.stringify({ args, stdin }))
process.stdout.write(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  num_turns: 1,
  result: JSON.stringify({ title: 'Atlante' }),
  permission_denials: [],
  usage: { input_tokens: 42, output_tokens: 12 },
}))
`,
    'utf8',
  )
  const secretGuidanceMarker = 'RESEARCHER_GUIDANCE_MARKER_DO_NOT_PUT_IN_ARGV_9182'
  const schemaFieldMarker = 'SCHEMA_DESCRIPTION_MARKER_7364'
  const userExcerptMarker = 'DOCUMENT_EXCERPT_MARKER_5519'
  const claudeReply = await complete(
    {
      providerId: 'claude-code',
      id: 'claude-sonnet-4-5',
      baseUrl: 'claude://local',
      contextTokens: 200_000,
      maxTokens: 16_384,
      claudeAccountPin: {},
    },
    {
      stage: 'record',
      system: `Extract accurately. ${secretGuidanceMarker}`,
      user: `Title: Atlante — ${userExcerptMarker}`,
      schema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: schemaFieldMarker, 'x-free-type': 'string' },
        },
        required: ['title'],
        additionalProperties: false,
      },
      max_tokens: 256,
    },
    undefined,
    undefined,
    undefined,
    [process.execPath, scriptPath],
  )
  assert.equal(JSON.parse(claudeReply.text).title, 'Atlante')
  const { readFileSync } = await import('node:fs')
  const captured = JSON.parse(readFileSync(dumpPath, 'utf8')) as { args: string[]; stdin: string }
  const joinedArgs = captured.args.join(' ')
  assert.equal(captured.args.includes('--json-schema'), false, 'Claude argv must NOT pass --json-schema')
  assert.equal(joinedArgs.includes(secretGuidanceMarker), false, 'Claude argv must NOT leak dynamic system/guidance text')
  assert.equal(joinedArgs.includes(schemaFieldMarker), false, 'Claude argv must NOT leak schema field descriptions')
  assert.equal(joinedArgs.includes(userExcerptMarker), false, 'Claude argv must NOT leak user text')
  assert.equal(captured.stdin.includes(secretGuidanceMarker), true, 'stdin must carry dynamic system/guidance')
  assert.equal(captured.stdin.includes(schemaFieldMarker), true, 'stdin must carry schema description')
  assert.equal(captured.stdin.includes(userExcerptMarker), true, 'stdin must carry user text')

  // --- P4-11: Oversized HTTP 200 completion response throws provider_unavailable with isUnbilledFailure === false ---
  const chunk1Mb = 'x'.repeat(1024 * 1024)
  const bigServerUrl = await startHttpServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.write('{"choices":[{"message":{"content":"')
    for (let i = 0; i < 17; i++) res.write(chunk1Mb)
    res.end('"},"finish_reason":"stop"}]}')
  })
  await assert.rejects(
    () =>
      complete(
        {
          providerId: 'openai-compatible',
          id: 'gpt-big',
          baseUrl: `${bigServerUrl}/v1`,
          contextTokens: 128_000,
          maxTokens: 4096,
        },
        SIMPLE_REQ,
      ),
    (err: unknown) =>
      err instanceof Error &&
      err.message === 'provider_unavailable' &&
      isUnbilledFailure(err) === false,
  )

  // --- P4-19: Strict Google & Anthropic fallback classifiers reject schema/property 400s without silent downgrade ---
  assert.equal(
    isExplicitGoogleStructuredUnsupported(
      'Invalid JSON payload received. Unknown name "additionalProperties" at \'generation_config.response_json_schema.properties[0]\': Cannot find field.',
    ),
    false,
    'Google nested schema property 400 must NOT trigger prompt-only fallback',
  )
  assert.equal(
    isExplicitGoogleStructuredUnsupported('JSON mode is not enabled for models/gemma-2-9b-it'),
    true,
    'Google explicit capability-unsupported 400 should allow prompt-only fallback',
  )
  assert.equal(
    isExplicitAnthropicToolUnsupported('tools.0.input_schema: additionalProperties is not supported on nested union'),
    false,
    'Anthropic tool input_schema validation 400 must NOT trigger prompt-only fallback',
  )
  assert.equal(
    isExplicitAnthropicToolUnsupported('Tool use is not supported for this model'),
    true,
    'Anthropic explicit tool-use unsupported 400 should allow prompt-only fallback',
  )

  let googleHits = 0
  let anthropicHits = 0
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.startsWith('https://generativelanguage.googleapis.com/')) {
      googleHits += 1
      return new Response(
        JSON.stringify({
          error: {
            message:
              'Invalid JSON payload received. Unknown name "patternProperties" at \'generation_config.response_json_schema.properties[0]\'',
          },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.startsWith('https://api.anthropic.com/')) {
      anthropicHits += 1
      return new Response(
        JSON.stringify({
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: 'tools.0.input_schema.properties.title: custom format is not supported',
          },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )
    }
    return origFetch(input)
  }) as typeof fetch
  t.after(() => {
    globalThis.fetch = origFetch
  })

  await assert.rejects(
    () =>
      complete(
        {
          providerId: 'google',
          id: 'gemini-2.5-flash',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          apiKey: 'g-key',
          contextTokens: 1_000_000,
          maxTokens: 8192,
        },
        SIMPLE_REQ,
      ),
    (err: unknown) => err instanceof Error && err.message === 'incompatible_schema',
  )
  assert.equal(googleHits, 1, 'Google schema validation 400 must NOT retry prompt-only')

  await assert.rejects(
    () =>
      complete(
        {
          providerId: 'anthropic',
          id: 'claude-sonnet-4-5',
          baseUrl: 'https://api.anthropic.com/v1',
          apiKey: 'a-key',
          contextTokens: 200_000,
          maxTokens: 16_384,
        },
        SIMPLE_REQ,
      ),
    (err: unknown) => err instanceof Error && err.message === 'incompatible_schema',
  )
  assert.equal(anthropicHits, 1, 'Anthropic input_schema 400 must NOT retry prompt-only')
})

test('P4-5 & P4-6 & P4-15 & P4-20: cross-connection secret screening, atomic generation-scoped keychain rollback, canonical URL preservation, and keychainAvailable', async (t) => {
  const { q, lib, root } = fixture(t)
  const keyring = new Map<string, string>()
  let failOnAccountSubstr: string | null = null
  let failCount = 0
  let keyringUnavailable = false
  const conns = new Connections(q, root, async (_svc, account) => {
    if (keyringUnavailable) throw Error('keyring_locked')
    return {
      async getPassword() { return keyring.get(account) ?? null },
      async setPassword(v: string) {
        if (failOnAccountSubstr && account.includes(failOnAccountSubstr)) {
          failCount += 1
          throw Error('simulated_keyring_write_failure')
        }
        keyring.set(account, v)
      },
      async deleteCredential() { return keyring.delete(account) },
    }
  })
  const engine = new Engine(q, lib, async () => {})
  const ws = new Workspace(q, lib, conns, engine, new Reviews(q), async () => {}, render, async () => ({ ready: true }), undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, null)

  // P4-20: providerConfigLoad reports keychainAvailable accurately!
  const loadAvail = (await ws.call('providerConfigLoad', {})) as { keychainAvailable: boolean }
  assert.equal(loadAvail.keychainAvailable, true)
  keyringUnavailable = true
  const loadUnavail = (await ws.call('providerConfigLoad', {})) as { keychainAvailable: boolean }
  assert.equal(loadUnavail.keychainAvailable, false)
  keyringUnavailable = false

  const idA = randomUUID()
  const idB = randomUUID()
  const keyA1 = 'sk-original-alpha-111111'
  const keyB1 = 'sk-original-beta-222222'

  // P4-5: Typed key for Connection A embedded in Connection B's name/baseUrl/modelId MUST fail BEFORE any keychain/SQLite write!
  await assert.rejects(
    () =>
      ws.call('providerConfigApply', {
        expectedConfigRevision: conns.getConfigRevision(),
        config: {
          connections: [
            { id: idA, name: 'Conn A', provider: 'openai', baseUrl: 'https://api.openai.com/v1', hasKey: true },
            { id: idB, name: `Leaked ${keyA1}`, provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', hasKey: false },
          ],
          routes: { interaction: null, schemaSuggestion: null },
          extractionModels: {},
          ingestionModels: {},
          extractionSettings: {},
        },
        keys: [{ connectionId: idA, key: keyA1, remember: true }],
        removedKeys: [],
      }),
    /secret_in_message/,
  )
  assert.equal(keyring.size, 0, 'cross-connection secret leak must abort BEFORE any keyring write')
  assert.equal(conns.listConnections().length, 0, 'cross-connection secret leak must abort BEFORE any SQLite write')

  // Save initial remembered keys for A (openai-compatible) & B (openai)
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idA, name: 'Gateway A', provider: 'openai-compatible', baseUrl: 'https://api.example.org/v1', hasKey: true },
        { id: idB, name: 'OpenAI B', provider: 'openai', baseUrl: 'https://api.openai.com/v1', hasKey: true },
      ],
      routes: { interaction: { connectionId: idA, modelId: 'model-a' }, schemaSuggestion: null },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: idA, modelId: 'model-a' },
      reasoning: { connectionId: idB, modelId: 'gpt-4.1' },
    },
    keys: [
      { connectionId: idA, key: keyA1, remember: true },
      { connectionId: idB, key: keyB1, remember: true },
    ],
    removedKeys: [],
  })
  const targetA = conns.routeTarget('fields')!
  const targetB = conns.routeTarget('reasoning')!
  assert.equal((await conns.load(targetA)).apiKey, keyA1)
  assert.equal((await conns.load(targetB)).apiKey, keyB1)

  // P4-6: Multi-connection Apply where 2nd keychain write fails MUST roll back 1st staged key and keep BOTH originals intact!
  failOnAccountSubstr = idB
  await assert.rejects(
    () =>
      ws.call('providerConfigApply', {
        expectedConfigRevision: conns.getConfigRevision(),
        config: {
          connections: [
            { id: idA, name: 'Gateway A Updated', provider: 'openai-compatible', baseUrl: 'https://api.example.org/v1', hasKey: true },
            { id: idB, name: 'OpenAI B Updated', provider: 'openai', baseUrl: 'https://api.openai.com/v1', hasKey: true },
          ],
          routes: { interaction: { connectionId: idA, modelId: 'model-a' }, schemaSuggestion: null },
          extractionModels: {},
          ingestionModels: {},
          extractionSettings: {},
        },
        extractionRoutes: {
          fields: { connectionId: idA, modelId: 'model-a' },
          reasoning: { connectionId: idB, modelId: 'gpt-4.1' },
        },
        keys: [
          { connectionId: idA, key: 'sk-rotated-alpha-new', remember: true },
          { connectionId: idB, key: 'sk-rotated-beta-new', remember: true },
        ],
        removedKeys: [],
      }),
    /keyring_unavailable/,
  )
  failOnAccountSubstr = null
  assert.equal(failCount, 1)
  assert.equal(keyring.size, 2, 'rolled-back staged entry for A must be deleted, leaving only the 2 active entries')
  assert.equal((await conns.load(targetA)).apiKey, keyA1, 'Connection A original key MUST survive failed Apply')
  assert.equal((await conns.load(targetB)).apiKey, keyB1, 'Connection B original key MUST survive failed Apply')
  assert.equal(conns.listConnections().find(c => c.id === idA)?.name, 'Gateway A', 'SQLite must remain untouched on failed Apply')

  // P4-15: Canonically equivalent URL edit (uppercase host + default :443 + trailing slash) preserves remembered key!
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idA, name: 'Gateway A', provider: 'openai-compatible', baseUrl: 'https://API.EXAMPLE.ORG:443/v1/', hasKey: true },
        { id: idB, name: 'OpenAI B', provider: 'openai', baseUrl: 'https://api.openai.com/v1', hasKey: true },
      ],
      routes: { interaction: { connectionId: idA, modelId: 'model-a' }, schemaSuggestion: null },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: idA, modelId: 'model-a' },
      reasoning: { connectionId: idB, modelId: 'gpt-4.1' },
    },
    keys: [],
    removedKeys: [],
  })
  assert.equal((await conns.load(conns.routeTarget('fields')!)).apiKey, keyA1, 'canonical URL edit must keep remembered key')

  // Forget removes generation-scoped keychain entry cleanly
  await conns.forget(idA)
  assert.equal(keyring.size, 1, 'forget must delete generation-scoped keychain entry for A')
  assert.equal((await conns.load(targetB)).apiKey, keyB1)
})

test('P4-1, P4-2, P4-9, P4-10, P4-13, P4-14, P4-17: resume consent/bounds/historical load, pin invalidation, dual durableSaveSelection, batch dedup, and rename limit/pin preservation', async (t) => {
  const { q, lib, root, file } = fixture(t)
  const keyring = new Map<string, string>()
  const conns = new Connections(q, root, async (_svc, account) => ({
    async getPassword() { return keyring.get(account) ?? null },
    async setPassword(v: string) { keyring.set(account, v) },
    async deleteCredential() { return keyring.delete(account) },
  }))

  let gateResolve: (() => void) | null = null
  const gatePromise = () => new Promise<void>((r) => { gateResolve = r })
  let blockRuns = false
  const runEvents: Array<{ jobId: string; pinInvalidated: boolean; error?: string }> = []
  const engine = new Engine(
    q,
    lib,
    async (claimed, _source, _signal, admissionPin) => {
      if (admissionPin?.invalidated) {
        runEvents.push({ jobId: claimed.id, pinInvalidated: true })
        throw Error('connection_changed')
      }
      if (blockRuns) {
        await gatePromise()
      }
      if (admissionPin?.invalidated) {
        runEvents.push({ jobId: claimed.id, pinInvalidated: true })
        throw Error('connection_changed')
      }
      runEvents.push({ jobId: claimed.id, pinInvalidated: false })
      q.publish(
        claimed,
        claimed.version + 1,
        { answers: {}, snapshot: { records: [{ title: 'Ok' }], values: [], coverage: { processingComplete: true } } },
        true,
      )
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
    async (_cfg, req) => {
      if (req.stage === 'chat') {
        return { text: JSON.stringify({ intent: 'generate', focus: null }), inputTokens: 10, outputTokens: 5 }
      }
      return {
        text: JSON.stringify({
          template: { _description: 'Books', title: 'string' },
          fieldDescriptions: {},
        }),
        inputTokens: 20,
        outputTokens: 10,
      }
    },
    undefined,
    undefined,
    undefined,
    null,
  )

  const proj = lib.create('P4 Round 1')
  const file2 = join(root, 'second-doc.pdf')
  const file3 = join(root, 'third-doc.pdf')
  const file4 = join(root, 'fourth-doc.pdf')
  writeFileSync(file2, '%PDF-1.6\nSecond distinct document\n%%EOF')
  writeFileSync(file3, '%PDF-1.6\nThird distinct document\n%%EOF')
  writeFileSync(file4, '%PDF-1.6\nFourth distinct document\n%%EOF')
  const src1 = await lib.importPDF(proj.id, file)
  const src2 = await lib.importPDF(proj.id, file2)
  const src3 = await lib.importPDF(proj.id, file3)
  const src4 = await lib.importPDF(proj.id, file4)
  const schemaRev = (await ws.call('initializeSchemaRevision', {
    projectId: proj.id,
    name: 'Doc Schema',
    definition,
  })) as { id: string }

  const idA = randomUUID()
  const idB = randomUUID()
  const idSmall = randomUUID()
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idA, name: 'Custom Gateway', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:18801/v1', hasKey: true },
        { id: idB, name: 'Reasoning Server', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:18802/v1', hasKey: true },
        { id: idSmall, name: 'Small Local', provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', hasKey: false },
      ],
      routes: {
        interaction: { connectionId: idA, modelId: 'custom-large-v1' },
        schemaSuggestion: { connectionId: idA, modelId: 'custom-large-v1' },
      },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: idA, modelId: 'custom-large-v1' },
      reasoning: { connectionId: idB, modelId: 'reason-model-1' },
    },
    keys: [
      { connectionId: idA, key: 'sk-alpha-v1-secret', remember: true },
      { connectionId: idB, key: 'sk-beta-v1-secret', remember: true },
    ],
    removedKeys: [],
  })

  // Simulate migrated v6 custom route limits (131072 / 16384) on Connection A's fields route!
  q.write(() => {
    q.db.prepare("UPDATE route SET contextTokens=131072, maxTokens=16384 WHERE role='fields'").run()
  })
  // Mint a generateToken via schemaChat before rename-only Apply (P4-14)!
  const chatRes = (await ws.call('schemaChat', {
    projectId: proj.id,
    message: 'Generate a template for this document',
    activeSourceRevisionId: src1.id,
    operationId: randomUUID(),
  })) as { kind: string; generateToken?: string }
  assert.equal(chatRes.kind, 'requested')
  assert.ok(chatRes.generateToken, 'expected generateToken to be minted')

  // P4-14: Rename-only providerConfigApply with Catalog output_tokens: 12000 (which exceeds default 4096 but fits preserved 16384)
  // MUST succeed, preserve route limits (131072/16384), AND preserve the minted generateToken!
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idA, name: 'Custom Gateway Renamed', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:18801/v1', hasKey: true },
        { id: idB, name: 'Reasoning Server', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:18802/v1', hasKey: true },
        { id: idSmall, name: 'Small Local', provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', hasKey: false },
      ],
      routes: {
        interaction: { connectionId: idA, modelId: 'custom-large-v1' },
        schemaSuggestion: { connectionId: idA, modelId: 'custom-large-v1' },
      },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {
        catalog: { unified: { input_tokens: 40_000, output_tokens: 12_000 } },
      },
    },
    extractionRoutes: {
      fields: { connectionId: idA, modelId: 'custom-large-v1' },
      reasoning: { connectionId: idB, modelId: 'reason-model-1' },
    },
    keys: [],
    removedKeys: [],
  })
  assert.equal(conns.listRoutes().fields?.contextTokens, 131_072, 'rename must preserve migrated contextTokens')
  assert.equal(conns.listRoutes().fields?.maxTokens, 16_384, 'rename must preserve migrated maxTokens')
  // Consuming the generateToken minted BEFORE rename-only Apply must STILL succeed!
  const genAfterRename = (await ws.call('generateSchema', {
    projectId: proj.id,
    sourceRevisionIds: [src1.id],
    generateToken: chatRes.generateToken,
    operationId: randomUUID(),
  })) as { definition: unknown }
  assert.ok(genAfterRename.definition, 'rename-only Apply must not clear valid assistant continuation pins')

  // Clear Catalog override for subsequent single-doc Article tests
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idA, name: 'Custom Gateway Renamed', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:18801/v1', hasKey: true },
        { id: idB, name: 'Reasoning Server', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:18802/v1', hasKey: true },
        { id: idSmall, name: 'Small Local', provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', hasKey: false },
      ],
      routes: {
        interaction: { connectionId: idA, modelId: 'custom-large-v1' },
        schemaSuggestion: { connectionId: idA, modelId: 'custom-large-v1' },
      },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: idA, modelId: 'custom-large-v1' },
      reasoning: { connectionId: idB, modelId: 'reason-model-1' },
    },
    keys: [],
    removedKeys: [],
  })

  const targetA = conns.routeTarget('fields')!
  const targetB = conns.routeTarget('reasoning')!
  const smallTarget: Target = {
    id: idSmall,
    provider: 'ollama',
    model: 'tiny-local-32k',
    baseUrl: 'http://127.0.0.1:11434',
    contextTokens: 32_768,
    maxTokens: 8_192,
    credential: 'none',
  }

  // --- P4-9: durableRead, durableHistory, and durableSaveSelection dual-target support ---
  blockRuns = true
  const dualIds = (await ws.call('admit', {
    request: randomUUID(),
    projectId: proj.id,
    sourceIds: [src1.id],
    schemaId: schemaRev.id,
    mode: 'single',
    target: targetA,
    reasoningTarget: targetB,
  })) as string[]
  const dualJobId = dualIds[0]!
  await ws.call('control', { id: dualJobId, intent: 'PAUSE' })
  gateResolve?.()
  blockRuns = false
  await engine.idle()

  const dualRead = (await ws.call('durableRead', { id: dualJobId })) as any
  assert.equal(dualRead.selection.target.id, idA)
  assert.equal(dualRead.selection.target.model, 'custom-large-v1')
  assert.equal(dualRead.selection.reasoningTarget.id, idB)
  assert.equal(dualRead.selection.reasoningTarget.model, 'reason-model-1')
  assert.deepEqual(dualRead.selection.method.models, {
    fields: `${idA}::custom-large-v1`,
    reasoning: `${idB}::reason-model-1`,
  })
  const dualHist = (await ws.call('durableHistory', { id: dualJobId, summary: true })) as any
  assert.equal(dualHist.effective[0].configuration.models.fields.model, 'custom-large-v1')
  assert.equal(dualHist.effective[0].configuration.models.reasoning.model, 'reason-model-1')

  // Enter editing -> settings-only save preserves reasoningTarget!
  const editAck = (await ws.call('durableCommand', {
    id: dualJobId,
    commandId: randomUUID(),
    expectedVersion: dualRead.controlVersion,
    action: 'editing',
  })) as { controlVersion: number }
  const savedSettingsOnly = (await ws.call('durableSaveSelection', {
    id: dualJobId,
    expectedVersion: editAck.controlVersion,
    schemaRevisionId: schemaRev.id,
    method: { models: null, settings: dualRead.selection.method.settings },
    startPage: 2,
  })) as { controlVersion: number }
  const afterSettingsOnly = (await ws.call('durableRead', { id: dualJobId })) as any
  assert.equal(afterSettingsOnly.pendingSelection.reasoningTarget.id, idB, 'settings-only save MUST preserve reasoningTarget')
  assert.equal(afterSettingsOnly.pendingSelection.reasoningTarget.model, 'reason-model-1')

  // Explicit reasoningTarget: null clears reasoning to follow fields!
  const savedFollowFields = (await ws.call('durableSaveSelection', {
    id: dualJobId,
    expectedVersion: savedSettingsOnly.controlVersion,
    schemaRevisionId: schemaRev.id,
    reasoningTarget: null,
  })) as { controlVersion: number }
  const afterFollowFields = (await ws.call('durableRead', { id: dualJobId })) as any
  assert.equal(afterFollowFields.pendingSelection.reasoningTarget, null, 'reasoningTarget: null MUST clear distinct reasoning')

  // Explicit double-colon model key sharing Connection A resolves cleanly!
  await ws.call('durableSaveSelection', {
    id: dualJobId,
    expectedVersion: savedFollowFields.controlVersion,
    schemaRevisionId: schemaRev.id,
    reasoningTarget: `${idA}::reason-on-same-conn`,
  })
  const afterSameConn = (await ws.call('durableRead', { id: dualJobId })) as any
  assert.equal(afterSameConn.pendingSelection.reasoningTarget.id, idA)
  assert.equal(afterSameConn.pendingSelection.reasoningTarget.model, 'reason-on-same-conn')

  // --- P4-1: Consent bypass via reasoningTarget-only on resume & durableCommand ---
  await assert.rejects(
    () =>
      ws.call('resume', {
        id: dualJobId,
        confirmedUnknown: false,
        reasoningTarget: smallTarget,
      }),
    /connection_changed/,
    'resume with unconsented reasoningTarget (and no target) MUST fail closed',
  )
  await assert.rejects(
    () =>
      ws.call('durableCommand', {
        id: dualJobId,
        commandId: randomUUID(),
        expectedVersion: afterSameConn.controlVersion,
        action: 'resume',
        reasoningTarget: smallTarget,
      }),
    /invalid_request/,
    'durableCommand with mismatched reasoningTarget (and no target) MUST fail closed',
  )

  // Clear staged pendingSelection before testing P4-13 confirmedOriginalTarget resume!
  await ws.call('durableCommand', {
    id: dualJobId,
    commandId: randomUUID(),
    expectedVersion: afterSameConn.controlVersion,
    action: 'discard',
  })

  // --- P4-13: Confirmed original-target resume after changing Connection A's assigned route model ---
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idA, name: 'Custom Gateway Renamed', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:18801/v1', hasKey: true },
        { id: idB, name: 'Reasoning Server', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:18802/v1', hasKey: true },
        { id: idSmall, name: 'Small Local', provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', hasKey: false },
      ],
      routes: {
        interaction: { connectionId: idA, modelId: 'custom-large-v2' },
        schemaSuggestion: { connectionId: idA, modelId: 'custom-large-v2' },
      },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: idA, modelId: 'custom-large-v2' },
      reasoning: { connectionId: idB, modelId: 'reason-model-1' },
    },
    keys: [],
    removedKeys: [],
  })
  // Without confirmedOriginalTarget -> rejects; WITH confirmedOriginalTarget: true + pinned selection/control -> SUCCEEDS!
  await assert.rejects(
    () => ws.call('resume', { id: dualJobId, confirmedUnknown: false }),
    /connection_changed/,
  )
  const pausedDual = q.get(dualJobId)
  await ws.call('resume', {
    id: dualJobId,
    confirmedUnknown: false,
    confirmedOriginalTarget: true,
    expectedSelectionId: pausedDual.inputs.selectionId,
    expectedControlVersion: pausedDual.controlVersion,
  })
  await engine.idle()
  assert.equal(q.get(dualJobId).state, 'complete', 'confirmedOriginalTarget resume after route model change MUST succeed')
  assert.equal(q.get(dualJobId).inputs.target.model, 'custom-large-v1')

  // --- P4-2: Rotating Connection A's key invalidates queued Job A's pin WITHOUT evicting it or breaking unrelated Job B ---
  blockRuns = true
  const targetA2 = conns.routeTarget('fields')!
  const jobBlockIds = (await ws.call('admit', {
    request: randomUUID(),
    projectId: proj.id,
    sourceIds: [src1.id],
    schemaId: schemaRev.id,
    mode: 'single',
    target: targetA2,
    reasoningTarget: targetB,
  })) as string[]
  // Queue a second job on src2 while jobBlockIds[0] is running inside the gate!
  const jobQueuedIds = (await ws.call('admit', {
    request: randomUUID(),
    projectId: proj.id,
    sourceIds: [src2.id],
    schemaId: schemaRev.id,
    mode: 'single',
    target: targetA2,
    reasoningTarget: targetB,
  })) as string[]
  // Rotate Connection A's API key while jobQueuedIds[0] is queued!
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idA, name: 'Custom Gateway Renamed', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:18801/v1', hasKey: true },
        { id: idB, name: 'Reasoning Server', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:18802/v1', hasKey: true },
        { id: idSmall, name: 'Small Local', provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', hasKey: false },
      ],
      routes: {
        interaction: { connectionId: idA, modelId: 'custom-large-v2' },
        schemaSuggestion: { connectionId: idA, modelId: 'custom-large-v2' },
      },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: idA, modelId: 'custom-large-v2' },
      reasoning: { connectionId: idB, modelId: 'reason-model-1' },
    },
    keys: [{ connectionId: idA, key: 'sk-alpha-v2-rotated-key', remember: true }],
    removedKeys: [],
  })
  assert.equal(engine.activeAdmissionPinCount, 0, 'P4R2-2: rotated connection pins must purge raw keys and leave 0 active pins')
  assert.ok(engine.invalidatedAdmissionPinCount >= 2, 'P4-2 + P4R2-2: key rotation must keep invalidated pin tombstones (never evict them!)')
  blockRuns = false
  gateResolve?.()
  await engine.idle()
  assert.equal(q.get(jobBlockIds[0]!).state, 'failed')
  assert.equal(q.get(jobBlockIds[0]!).error, 'connection_changed')
  assert.equal(q.get(jobQueuedIds[0]!).state, 'failed', 'queued job MUST fail with connection_changed, never adopt rotated key')
  assert.equal(q.get(jobQueuedIds[0]!).error, 'connection_changed')

  // --- P4-17: Engine.resume validates Catalog budget against replacement target bounds BEFORE clearing unknown calls ---
  const catalogSchemaRev = (await ws.call('initializeSchemaRevision', {
    projectId: proj.id,
    name: 'Catalog Schema',
    definition: { ...definition, recordScope: 'records' as const },
  })) as { id: string }
  // Set fields = large targetA2 (128k/16k via UPDATE), reasoning = same
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idA, name: 'Custom Gateway Renamed', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:18801/v1', hasKey: true },
        { id: idB, name: 'Reasoning Server', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:18802/v1', hasKey: true },
        { id: idSmall, name: 'Small Local', provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', hasKey: false },
      ],
      routes: {
        interaction: { connectionId: idA, modelId: 'custom-large-v2' },
        schemaSuggestion: { connectionId: idA, modelId: 'custom-large-v2' },
      },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: idA, modelId: 'custom-large-v2' },
      reasoning: null,
    },
    keys: [],
    removedKeys: [],
  })
  q.write(() => {
    q.db.prepare("UPDATE route SET contextTokens=131072, maxTokens=16384 WHERE role='fields'").run()
  })
  const largeTarget = conns.routeTarget('fields')!
  blockRuns = true
  const catIds = (await ws.call('admit', {
    request: randomUUID(),
    projectId: proj.id,
    sourceIds: [src3.id],
    schemaId: catalogSchemaRev.id,
    mode: 'single',
    target: largeTarget,
    methodSettings: { unified: { defaults: 12, input_tokens: 40_000, output_tokens: 8_192, entry_version: 13 } },
  })) as string[]
  const catJobId = catIds[0]!
  await ws.call('control', { id: catJobId, intent: 'PAUSE' })
  gateResolve?.()
  blockRuns = false
  await engine.idle()
  // Record an unanswered unknown call on the paused Catalog job
  q.write(() => {
    q.db
      .prepare('INSERT INTO call(job,id,attempt,answered) VALUES(?,?,?,0)')
      .run(catJobId, 'k-unknown-p4-17', 'att-1')
  })
  assert.equal(q.unknown(catJobId).length, 1)
  // Switch live fields route to smallTarget (32k / 4096) -> resuming with smallTarget violates input_tokens/output_tokens!
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idA, name: 'Custom Gateway Renamed', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:18801/v1', hasKey: true },
        { id: idB, name: 'Reasoning Server', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:18802/v1', hasKey: true },
        { id: idSmall, name: 'Small Local', provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', hasKey: false },
      ],
      routes: {
        interaction: { connectionId: idA, modelId: 'custom-large-v2' },
        schemaSuggestion: { connectionId: idA, modelId: 'custom-large-v2' },
      },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: idSmall, modelId: 'tiny-local-32k' },
      reasoning: null,
    },
    keys: [],
    removedKeys: [],
  })
  const liveSmall = conns.routeTarget('fields')!
  assert.equal(liveSmall.contextTokens, 32_768)
  await assert.rejects(
    () => ws.call('resume', { id: catJobId, confirmedUnknown: true, target: liveSmall }),
    /selection_invalid/,
    'P4-17: resume with replacement target too small for Catalog budget MUST reject selection_invalid',
  )
  assert.equal(q.get(catJobId).state, 'paused', 'rejected resume must leave job paused')
  assert.equal(q.get(catJobId).inputs.target.id, idA, 'rejected resume must leave original target unchanged')
  assert.equal(q.unknown(catJobId).length, 1, 'rejected resume MUST NOT clear unknown calls')
  await ws.call('control', { id: catJobId, intent: 'STOP' })
  await engine.idle()

  // --- P4-10: Batch deduplication distinguishes model & reasoningTarget changes on the same connection ---
  const batch1 = (await ws.call('openBatchExtraction', {
    projectId: proj.id,
    schemaRevisionId: schemaRev.id,
    strategy: 'ARTICLE',
    sourceDocumentIds: [src4.documentId],
    trial: true,
    target: liveSmall,
  })) as { disposition: string; batchExtraction: { batchExtractionId: string } }
  assert.equal(batch1.disposition, 'created')
  await engine.idle()
  const batch1Replay = (await ws.call('openBatchExtraction', {
    projectId: proj.id,
    schemaRevisionId: schemaRev.id,
    strategy: 'ARTICLE',
    sourceDocumentIds: [src4.documentId],
    trial: true,
    target: liveSmall,
  })) as { disposition: string; batchExtraction: { batchExtractionId: string } }
  assert.equal(batch1Replay.disposition, 'replayed')
  assert.equal(batch1Replay.batchExtraction.batchExtractionId, batch1.batchExtraction.batchExtractionId)

  // Change ONLY the model on the SAME connection idSmall -> MUST create a new batch, NEVER replay batch1!
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idA, name: 'Custom Gateway Renamed', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:18801/v1', hasKey: true },
        { id: idB, name: 'Reasoning Server', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:18802/v1', hasKey: true },
        { id: idSmall, name: 'Small Local', provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', hasKey: false },
      ],
      routes: {
        interaction: { connectionId: idA, modelId: 'custom-large-v2' },
        schemaSuggestion: { connectionId: idA, modelId: 'custom-large-v2' },
      },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: idSmall, modelId: 'qwen3:8b' },
      reasoning: null,
    },
    keys: [],
    removedKeys: [],
  })
  const liveSmallModel2 = conns.routeTarget('fields')!
  const batch2 = (await ws.call('openBatchExtraction', {
    projectId: proj.id,
    schemaRevisionId: schemaRev.id,
    strategy: 'ARTICLE',
    sourceDocumentIds: [src4.documentId],
    trial: true,
    target: liveSmallModel2,
  })) as { disposition: string; batchExtraction: { batchExtractionId: string } }
  assert.equal(batch2.disposition, 'created', 'same connection with different model MUST create a new batch')
  assert.notEqual(batch2.batchExtraction.batchExtractionId, batch1.batchExtraction.batchExtractionId)
  await engine.idle()

  // Same fields model, add distinct reasoningTarget -> MUST create a new batch, NEVER replay batch2!
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idA, name: 'Custom Gateway Renamed', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:18801/v1', hasKey: true },
        { id: idB, name: 'Reasoning Server', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:18802/v1', hasKey: true },
        { id: idSmall, name: 'Small Local', provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', hasKey: false },
      ],
      routes: {
        interaction: { connectionId: idA, modelId: 'custom-large-v2' },
        schemaSuggestion: { connectionId: idA, modelId: 'custom-large-v2' },
      },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: idSmall, modelId: 'qwen3:8b' },
      reasoning: { connectionId: idB, modelId: 'reason-model-1' },
    },
    keys: [],
    removedKeys: [],
  })
  const batch3 = (await ws.call('openBatchExtraction', {
    projectId: proj.id,
    schemaRevisionId: schemaRev.id,
    strategy: 'ARTICLE',
    sourceDocumentIds: [src4.documentId],
    trial: true,
    target: conns.routeTarget('fields')!,
    reasoningTarget: conns.routeTarget('reasoning')!,
  })) as { disposition: string; batchExtraction: { batchExtractionId: string } }
  assert.equal(batch3.disposition, 'created', 'adding distinct reasoningTarget MUST create a new batch')
  assert.notEqual(batch3.batchExtraction.batchExtractionId, batch2.batchExtraction.batchExtractionId)
  await engine.idle()
})

test('P4-3: Eager Claude Code account pinning blocks account switches across queued jobs, multi-window generateSchema, and continuation tokens', async (t) => {
  const { q, lib, root, file } = fixture(t)
  const claudeDir = mkdtempSync(join(tmpdir(), 'free-p4-r1-claude-pin-'))
  t.after(() => rmSync(claudeDir, { recursive: true, force: true }))
  const accountFile = join(claudeDir, 'account.txt')
  writeFileSync(accountFile, 'alice@example.org', 'utf8')
  const fakeClaudeScript = join(claudeDir, 'fake-claude.mjs')
  writeFileSync(
    fakeClaudeScript,
    `
import { readFileSync } from 'node:fs'
const args = process.argv.slice(2)
const email = readFileSync(${JSON.stringify(accountFile)}, 'utf8').trim()
if (args[0] === 'auth' && args[1] === 'status') {
  process.stdout.write(JSON.stringify({ loggedIn: true, email, orgId: 'org-1', authMethod: 'oauth' }))
  process.exit(0)
}
const stdin = readFileSync(0, 'utf8')
const replyText = stdin.includes('Classify') || stdin.includes('intent')
  ? JSON.stringify({ intent: 'extract', focus: null })
  : JSON.stringify({ template: { _description: 'Books', title: 'string' }, fieldDescriptions: {} })
process.stdout.write(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  num_turns: 1,
  result: replyText,
  permission_denials: [],
  usage: { input_tokens: 40, output_tokens: 15 },
}))
`,
    'utf8',
  )
  const claudeExec: [string, string] = [process.execPath, fakeClaudeScript]
  const conns = new Connections(q, root)

  let gateResolve: (() => void) | null = null
  let blockFirst = true
  const seenQueuedPins: Array<string | undefined> = []
  const engine = new Engine(
    q,
    lib,
    async (claimed, _source, signal, admissionPin) => {
      if (blockFirst) {
        blockFirst = false
        await new Promise<void>((r) => { gateResolve = r })
        q.publish(
          claimed,
          1,
          { answers: {}, snapshot: { records: [{ title: 'Blocker' }], values: [], coverage: { processingComplete: true } } },
          true,
        )
        return
      }
      seenQueuedPins.push(admissionPin?.claudeAccountPin?.fingerprint)
      // Execute a real complete() call using the admissionPin's claudeAccountPin!
      await complete(
        {
          providerId: 'claude-code',
          id: 'claude-sonnet-4-5',
          baseUrl: 'claude://local',
          contextTokens: 200_000,
          maxTokens: 16_384,
          claudeAccountPin: admissionPin?.claudeAccountPin,
        },
        SIMPLE_REQ,
        signal,
        undefined,
        undefined,
        claudeExec,
      )
      q.publish(
        claimed,
        1,
        { answers: {}, snapshot: { records: [{ title: 'ShouldNotRun' }], values: [], coverage: { processingComplete: true } } },
        true,
      )
    },
    () => conns.getCodexAuthEpoch(),
    () => conns.getClaudeAuthEpoch(),
  )
  let generateCalls = 0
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
    async (cfg, req, signal, _exec, beforeRetry) => {
      if (req.stage === 'schema') {
        generateCalls += 1
        // After window 1 succeeds under alice, switch the Claude account to bob before window 2!
        const res = await complete(cfg, req, signal, undefined, beforeRetry, claudeExec)
        if (generateCalls === 1) {
          writeFileSync(accountFile, 'bob@example.org', 'utf8')
        }
        return res
      }
      return complete(cfg, req, signal, undefined, beforeRetry, claudeExec)
    },
    undefined,
    undefined,
    undefined,
    claudeExec,
  )

  const claudeId = randomUUID()
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: claudeId, name: 'Claude Code', provider: 'claude-code', baseUrl: null, hasKey: false },
      ],
      routes: {
        interaction: { connectionId: claudeId, modelId: 'claude-sonnet-4-5' },
        schemaSuggestion: { connectionId: claudeId, modelId: 'claude-sonnet-4-5' },
      },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: claudeId, modelId: 'claude-sonnet-4-5' },
      reasoning: null,
    },
    keys: [],
    removedKeys: [],
  })
  const claudeTarget = conns.routeTarget('fields')!
  const proj = lib.create('Claude Pin Project')
  const file2 = join(claudeDir, 'second-claude-doc.pdf')
  writeFileSync(file2, '%PDF-1.6\nSecond Claude distinct document\n%%EOF')
  const src1 = await lib.importPDF(proj.id, file)
  const src2 = await lib.importPDF(proj.id, file2)
  const rev = (await ws.call('initializeSchemaRevision', {
    projectId: proj.id,
    name: 'Claude Schema',
    definition,
  })) as { id: string }

  // 1) Queued Claude job: admit blocker + queued job under alice@example.org -> switch to bob before queued job runs -> MUST fail with connection_changed!
  const blockerIds = (await ws.call('admit', {
    request: randomUUID(),
    projectId: proj.id,
    sourceIds: [src1.id],
    schemaId: rev.id,
    mode: 'single',
    target: claudeTarget,
  })) as string[]
  const queuedIds = (await ws.call('admit', {
    request: randomUUID(),
    projectId: proj.id,
    sourceIds: [src2.id],
    schemaId: rev.id,
    mode: 'single',
    target: claudeTarget,
  })) as string[]
  writeFileSync(accountFile, 'bob@example.org', 'utf8')
  gateResolve?.()
  await engine.idle()
  assert.equal(q.get(blockerIds[0]!).state, 'complete')
  assert.ok(seenQueuedPins[0], 'queued Claude job MUST have an eagerly pinned claudeAccountFingerprint')
  assert.equal(q.get(queuedIds[0]!).state, 'failed', 'queued Claude job MUST abort when account switches before start')
  assert.equal(q.get(queuedIds[0]!).error, 'connection_changed')

  // 2) Continuation token (schemaChat -> extractToken -> admit): mint under bob, switch to carol -> admit MUST reject with connection_changed!
  const chatReply = (await ws.call('schemaChat', {
    projectId: proj.id,
    message: 'Run extraction now',
    activeSourceRevisionId: src1.id,
    operationId: randomUUID(),
  })) as { kind: string; extractToken?: string }
  assert.equal(chatReply.kind, 'requested')
  assert.ok(chatReply.extractToken, 'schemaChat must mint extractToken')
  writeFileSync(accountFile, 'carol@example.org', 'utf8')
  await assert.rejects(
    () =>
      ws.call('admit', {
        request: randomUUID(),
        projectId: proj.id,
        sourceIds: [src1.id],
        schemaId: rev.id,
        mode: 'single',
        target: claudeTarget,
        extractToken: chatReply.extractToken,
      }),
    /connection_changed/,
    'admit with extractToken MUST fail closed when Claude account changed since chat turn',
  )

  // 3) Multi-window generateSchema: switch account between window 1 and window 2 -> MUST abort with connection_changed!
  writeFileSync(accountFile, 'alice@example.org', 'utf8')
  const bigLib = Object.create(lib) as typeof lib
  bigLib.documentMarkdown = () => ({ markdown: `${'Paragraph with historical evidence.\n\n'.repeat(2500)}` })
  const wsBig = new Workspace(
    q,
    bigLib,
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
    async (cfg, req, signal, _exec, beforeRetry) => {
      if (req.stage === 'schema') {
        generateCalls += 1
        const res = await complete(cfg, req, signal, undefined, beforeRetry, claudeExec)
        // Switch account after window 1 completes!
        writeFileSync(accountFile, 'dave@example.org', 'utf8')
        return res
      }
      return complete(cfg, req, signal, undefined, beforeRetry, claudeExec)
    },
    undefined,
    undefined,
    undefined,
    claudeExec,
  )
  generateCalls = 0
  await assert.rejects(
    () =>
      wsBig.call('generateSchema', {
        projectId: proj.id,
        sourceRevisionIds: [src1.id],
        operationId: randomUUID(),
      }),
    /connection_changed/,
    'multi-window Claude generateSchema MUST abort on window 2 when account switches after window 1',
  )
  assert.equal(generateCalls, 2, 'window 1 should run and window 2 should fail inside claudeCode account pin check')
})

test('P4R2-5, P4R2-17, P4R2-18: Claude auth identity fail-closed, strict structured-output refusal classifiers, and readBoundedText stream cancellation', async (t) => {
  resetTransportCapabilityCaches()

  // --- P4R2-5: auth status with loggedIn:true + authMethod only (no account-specific identity) MUST fail closed ---
  let claudeGenerateCalls = 0
  const claudeNoId = makeFakeClaudeCli(
    t,
    `
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'status') {
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'api_key_helper' }));
  process.exit(0);
}
process.stderr.write('GENERATION_SHOULD_NOT_RUN');
process.exit(1);
`,
  )
  const noIdStatus = await checkClaudeAuthStatus(AbortSignal.timeout(10_000), claudeNoId)
  assert.equal(noIdStatus.state, 'error', 'P4R2-5: authMethod alone without account identity must fail closed as error')
  await assert.rejects(
    () =>
      complete(
        {
          providerId: 'claude-code',
          id: 'claude-sonnet-4-5',
          baseUrl: 'claude://local',
          contextTokens: 200_000,
          maxTokens: 16_384,
        },
        SIMPLE_REQ,
        AbortSignal.timeout(10_000),
        undefined,
        undefined,
        claudeNoId,
      ),
    /provider_unavailable/,
  )
  assert.equal(claudeGenerateCalls, 0)

  // --- P4R2-17: Schema type/field validation errors MUST NOT trigger prompt-only downgrade ---
  assert.equal(
    isExplicitGoogleStructuredUnsupported('Invalid value at generationConfig.responseJsonSchema: unsupported type STRING', 400),
    false,
  )
  assert.equal(
    isExplicitAnthropicToolUnsupported('tools: unsupported type in input_schema', 400),
    false,
  )
  assert.equal(
    isExplicitOllamaStructuredUnsupported('invalid format at properties.title', 400),
    false,
  )

  let googleHits = 0
  let anthropicHits = 0
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.startsWith('https://generativelanguage.googleapis.com/')) {
      googleHits += 1
      return new Response(
        JSON.stringify({
          error: {
            message: 'Invalid value at generationConfig.responseJsonSchema: unsupported type STRING',
          },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.startsWith('https://api.anthropic.com/')) {
      anthropicHits += 1
      return new Response(
        JSON.stringify({
          type: 'error',
          error: { type: 'invalid_request_error', message: 'tools: unsupported type in input_schema' },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )
    }
    return origFetch(input, init)
  }) as typeof fetch
  t.after(() => {
    globalThis.fetch = origFetch
  })
  await assert.rejects(
    () =>
      complete(
        {
          providerId: 'google',
          id: 'gemini-2.5-flash',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          apiKey: 'AIza-p4r2-17-test',
          contextTokens: 1_000_000,
          maxTokens: 8_192,
        },
        SIMPLE_REQ,
      ),
    /incompatible_schema/,
  )
  assert.equal(googleHits, 1, 'P4R2-17: Google schema type error must NOT fall back to prompt-only')

  await assert.rejects(
    () =>
      complete(
        {
          providerId: 'anthropic',
          id: 'claude-sonnet-4-5',
          baseUrl: 'https://api.anthropic.com/v1',
          apiKey: 'sk-ant-p4r2-17-test',
          contextTokens: 200_000,
          maxTokens: 16_384,
        },
        SIMPLE_REQ,
      ),
    /incompatible_schema/,
  )
  assert.equal(anthropicHits, 1, 'P4R2-17: Anthropic input_schema error must NOT fall back to prompt-only')

  let ollamaHits = 0
  const ollamaUrl = await startHttpServer(t, (_req, res) => {
    ollamaHits += 1
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'invalid format at properties.title' }))
  })
  await assert.rejects(
    () =>
      complete(
        {
          providerId: 'ollama',
          id: 'llama3.2:latest',
          baseUrl: ollamaUrl,
          contextTokens: 128_000,
          maxTokens: 8_192,
        },
        SIMPLE_REQ,
      ),
    /incompatible_schema/,
  )
  assert.equal(ollamaHits, 1, 'P4R2-17: Ollama schema field error must NOT fall back to prompt-only')

  // --- P4R2-18: Oversized declared Content-Length cancels response.body stream and invokes onOversized BEFORE rejecting ---
  let cancelCalled = false
  let onOversizedCalled = false
  const stream = new ReadableStream<Uint8Array>({
    pull() {
      // Never emits chunks unless read; cancel() must be invoked proactively.
    },
    cancel() {
      cancelCalled = true
    },
  })
  const hugeResponse = new Response(stream, {
    status: 200,
    headers: { 'content-length': String(64 * 1024 * 1024) },
  })
  await assert.rejects(
    () =>
      readBoundedText(hugeResponse, 1024, false, () => {
        onOversizedCalled = true
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error && err.message === 'provider_unavailable')
      assert.equal(isUnbilledFailure(err), false)
      return true
    },
  )
  assert.equal(onOversizedCalled, true, 'P4R2-18: onOversized callback must abort underlying socket/request')
  assert.equal(cancelCalled, true, 'P4R2-18: oversized Content-Length must cancel response.body before rejecting')
})

test('P4R2-7, P4R2-8, P4R2-9, P4R2-19, P4R2-20: Unicode URL round-trip, connection-scoped reauth, secret screening, atomic keychain staging rollback/recovery, and post-commit cleanup safety', async (t) => {
  const { q, lib, root, file } = fixture(t)
  const store = new Map<string, string>()
  let failDeleteForAccount: string | null = null
  const makeEntry = async (_svc: string, account: string) => ({
    async setPassword(secret: string) {
      store.set(account, secret)
    },
    async getPassword() {
      return store.get(account) ?? null
    },
    async deleteCredential() {
      if (failDeleteForAccount && account === failDeleteForAccount) {
        throw Error('simulated_keychain_delete_error')
      }
      return store.delete(account)
    },
  })
  const conns = new Connections(q, root, makeEntry)
  const engine = new Engine(q, lib, async (claimed) => {
    q.publish(
      claimed,
      1,
      { answers: {}, snapshot: { records: [{ title: 'OK' }], values: [], coverage: { processingComplete: true } } },
      true,
    )
  })
  const ws = new Workspace(q, lib, conns, engine, new Reviews(q), async () => {}, render, async () => ({ ready: true }))

  // --- P4R2-19: Canonical UTF-8 percent-encoded Unicode base URLs round-trip cleanly, while %2f/%00/%ZZ reject ---
  const idUni = randomUUID()
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idUni, name: 'Café Gateway', provider: 'openai-compatible', baseUrl: 'https://api.example.org/café/v1', hasKey: true },
      ],
      routes: {
        interaction: { connectionId: idUni, modelId: 'gpt-4o-mini' },
        schemaSuggestion: null,
      },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: idUni, modelId: 'gpt-4o-mini' },
      reasoning: null,
    },
    keys: [{ connectionId: idUni, key: 'sk-unicode-v1-secret-999', remember: true }],
    removedKeys: [],
  })
  const loadedAfterUni = (await ws.call('providerConfigLoad', {})) as {
    config: { connections: Array<{ id: string; baseUrl: string | null }> }
  }
  const uniConn = loadedAfterUni.config.connections.find(c => c.id === idUni)!
  assert.equal(uniConn.baseUrl, 'https://api.example.org/caf%C3%A9/v1')
  // Round-tripping the stored canonical URL through a second providerConfigApply MUST succeed!
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idUni, name: 'Café Gateway Renamed', provider: 'openai-compatible', baseUrl: uniConn.baseUrl, hasKey: true },
      ],
      routes: {
        interaction: { connectionId: idUni, modelId: 'gpt-4o-mini' },
        schemaSuggestion: null,
      },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: idUni, modelId: 'gpt-4o-mini' },
      reasoning: null,
    },
    keys: [],
    removedKeys: [],
  })
  // Disallowed percent encodings (%2f, %00, malformed %ZZ) MUST still reject!
  for (const badUrl of [
    'https://api.example.org/a%2fb/v1',
    'https://api.example.org/a%00b/v1',
    'https://api.example.org/a%ZZb/v1',
  ]) {
    await assert.rejects(
      () =>
        ws.call('providerConfigApply', {
          expectedConfigRevision: conns.getConfigRevision(),
          config: {
            connections: [
              { id: randomUUID(), name: 'Bad', provider: 'openai-compatible', baseUrl: badUrl, hasKey: false },
            ],
            routes: { interaction: null, schemaSuggestion: null },
            extractionModels: {},
            ingestionModels: {},
            extractionSettings: {},
          },
          keys: [],
          removedKeys: [],
        }),
      /invalid_connection/,
    )
  }

  // --- P4R2-20: Connection-scoped reauthorize works for model-less session connections ---
  const idSessionOnly = randomUUID()
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idUni, name: 'Café Gateway Renamed', provider: 'openai-compatible', baseUrl: uniConn.baseUrl, hasKey: true },
        { id: idSessionOnly, name: 'Model-less Session', provider: 'openai', baseUrl: null, hasKey: true },
      ],
      routes: {
        interaction: { connectionId: idUni, modelId: 'gpt-4o-mini' },
        schemaSuggestion: null,
      },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: idUni, modelId: 'gpt-4o-mini' },
      reasoning: null,
    },
    keys: [{ connectionId: idSessionOnly, key: 'sk-session-initial-111', remember: false }],
    removedKeys: [],
  })
  // Simulate desktop restart with fresh Connections instance (in-memory session keys cleared, remembered keys NOT yet loaded!)
  const connsRestarted = new Connections(q, root, makeEntry)
  const wsRestarted = new Workspace(
    q,
    lib,
    connsRestarted,
    engine,
    new Reviews(q),
    async () => {},
    render,
    async () => ({ ready: true }),
  )
  assert.deepEqual(connsRestarted.keyStates()[idSessionOnly], { hasKey: false, credential: 'session' })
  await wsRestarted.call('reauthorize', {
    connectionId: idSessionOnly,
    apiKey: 'sk-session-restored-222',
    expectedProvider: 'openai',
    expectedBaseUrl: null,
  })
  assert.deepEqual(connsRestarted.keyStates()[idSessionOnly], { hasKey: true, credential: 'session' })

  // --- P4R2-7: Duplicate keys, newly submitted key in name, addConnection secret screening, durableSaveSelection secret screening ---
  await assert.rejects(
    () =>
      wsRestarted.call('providerConfigApply', {
        expectedConfigRevision: connsRestarted.getConfigRevision(),
        config: {
          connections: [
            { id: idUni, name: 'Café Gateway Renamed', provider: 'openai-compatible', baseUrl: uniConn.baseUrl, hasKey: true },
            { id: idSessionOnly, name: 'Model-less Session', provider: 'openai', baseUrl: null, hasKey: true },
          ],
          routes: { interaction: { connectionId: idUni, modelId: 'gpt-4o-mini' }, schemaSuggestion: null },
          extractionModels: {},
          ingestionModels: {},
          extractionSettings: {},
        },
        extractionRoutes: { fields: { connectionId: idUni, modelId: 'gpt-4o-mini' }, reasoning: null },
        keys: [
          { connectionId: idSessionOnly, key: 'sk-dup-1', remember: false },
          { connectionId: idSessionOnly, key: 'sk-dup-2', remember: false },
        ],
        removedKeys: [],
      }),
    /invalid_request/,
  )
  // Post-restart unloaded remembered secret pasted into addConnection name or model MUST be rejected!
  await assert.rejects(
    () =>
      wsRestarted.call('addConnection', {
        provider: 'ollama',
        name: 'Leaked sk-unicode-v1-secret-999 here',
        model: 'llama3.2',
      }),
    /secret_in_message/,
  )
  await assert.rejects(
    () =>
      wsRestarted.call('addConnection', {
        provider: 'ollama',
        model: 'model-with-sk-session-restored-222',
      }),
    /secret_in_message/,
  )
  // durableSaveSelection with active secret in target.model MUST be rejected!
  const proj = lib.create('P4R2-7 Project')
  const src = await lib.importPDF(proj.id, file)
  const rev = (await wsRestarted.call('initializeSchemaRevision', {
    projectId: proj.id,
    name: 'Schema',
    definition,
  })) as { id: string }
  const uniTarget = connsRestarted.routeTarget('fields')!
  const jobIds = (await wsRestarted.call('admit', {
    request: randomUUID(),
    projectId: proj.id,
    sourceIds: [src.id],
    schemaId: rev.id,
    mode: 'single',
    target: uniTarget,
  })) as string[]
  await engine.idle()
  const head = (await wsRestarted.call('durableRead', { id: jobIds[0]! })) as { controlVersion: number }
  await assert.rejects(
    () =>
      wsRestarted.call('durableSaveSelection', {
        id: jobIds[0]!,
        expectedControlVersion: head.controlVersion,
        schemaRevisionId: rev.id,
        target: { ...uniTarget, model: 'bad-sk-session-restored-222' },
      }),
    /secret_in_message/,
  )

  // --- P4R2-8: SQLite activation failure rolls back newly staged keychain credential (0 orphans) + crash recovery cleans pendingStage ---
  const accountsBeforeFail = [...store.keys()]
  assert.equal(accountsBeforeFail.length, 1)
  const originalAcct = accountsBeforeFail[0]!
  q.db.exec(`
    CREATE TEMP TRIGGER fail_conn_update_once
    BEFORE UPDATE ON connection
    BEGIN
      SELECT RAISE(ABORT, 'simulated_sqlite_commit_failure');
    END;
  `)
  await assert.rejects(
    () =>
      wsRestarted.call('providerConfigApply', {
        expectedConfigRevision: connsRestarted.getConfigRevision(),
        config: {
          connections: [
            { id: idUni, name: 'Café Gateway Renamed', provider: 'openai-compatible', baseUrl: uniConn.baseUrl, hasKey: true },
            { id: idSessionOnly, name: 'Model-less Session', provider: 'openai', baseUrl: null, hasKey: true },
          ],
          routes: { interaction: { connectionId: idUni, modelId: 'gpt-4o-mini' }, schemaSuggestion: null },
          extractionModels: {},
          ingestionModels: {},
          extractionSettings: {},
        },
        extractionRoutes: { fields: { connectionId: idUni, modelId: 'gpt-4o-mini' }, reasoning: null },
        keys: [{ connectionId: idUni, key: 'sk-staged-must-rollback-333', remember: true }],
        removedKeys: [],
      }),
    /invalid_connection/,
  )
  q.db.exec('DROP TRIGGER fail_conn_update_once')
  assert.deepEqual([...store.keys()], [originalAcct], 'P4R2-8: failed SQLite commit must roll back newly staged keychain account')
  assert.equal(store.get(originalAcct), 'sk-unicode-v1-secret-999', 'P4R2-8: original remembered credential must remain intact')
  // Simulate crash leaving an orphaned staged entry in preference.keychainPendingStage
  const profileRow = q.db.prepare('SELECT profile FROM connection LIMIT 1').get() as { profile: string }
  const orphanAcct = `${profileRow.profile}:orphaned-crash-stage`
  store.set(orphanAcct, 'sk-orphan-secret')
  q.write(() => {
    q.db
      .prepare('INSERT INTO preference(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run('keychainPendingStage', JSON.stringify({ [profileRow.profile]: [orphanAcct] }))
  })
  await connsRestarted.recoverPendingKeychainCleanup()
  assert.equal(store.has(orphanAcct), false, 'P4R2-8: startup recovery must delete orphaned staged keychain account')
  assert.equal(store.get(originalAcct), 'sk-unicode-v1-secret-999', 'P4R2-8: startup recovery must never delete active credential')

  // --- P4R2-9: Post-commit obsolete keychain deletion failure MUST NOT fail Apply (new key active + settings committed atomically) ---
  failDeleteForAccount = originalAcct
  await wsRestarted.call('providerConfigApply', {
    expectedConfigRevision: connsRestarted.getConfigRevision(),
    config: {
      connections: [
        { id: idUni, name: 'Café Gateway Renamed', provider: 'openai-compatible', baseUrl: uniConn.baseUrl, hasKey: true },
        { id: idSessionOnly, name: 'Model-less Session', provider: 'openai', baseUrl: null, hasKey: true },
      ],
      routes: { interaction: { connectionId: idUni, modelId: 'gpt-4o-mini' }, schemaSuggestion: null },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: { article: { reading: 'source_spans' } },
    },
    extractionRoutes: { fields: { connectionId: idUni, modelId: 'gpt-4o-mini' }, reasoning: null },
    keys: [{ connectionId: idUni, key: 'sk-unicode-v2-committed-444', remember: true }],
    removedKeys: [],
  })
  failDeleteForAccount = null
  const loadedNewCfg = await connsRestarted.load(connsRestarted.routeTarget('fields')!)
  assert.equal(loadedNewCfg.apiKey, 'sk-unicode-v2-committed-444', 'P4R2-9: replacement key must be active')
  const loadedPrefs = (await wsRestarted.call('providerConfigLoad', {})) as {
    config: { extractionSettings: { article?: { reading?: string } } }
  }
  assert.equal(
    loadedPrefs.config.extractionSettings.article?.reading,
    'source_spans',
    'P4R2-9: extractionSettings must commit in the same atomic transaction as activation',
  )
  // Later cleanup recovers the deferred obsolete account
  await connsRestarted.recoverPendingKeychainCleanup()
  assert.equal(store.has(originalAcct), false, 'P4R2-9: deferred obsolete keychain entry cleaned up on recovery')
})

test('P4R2-1, P4R2-2, P4R2-3, P4R2-4: resume controlVersion/selectionId pinning, deleted UUID non-reuse, Claude reasoning-only extractToken, and resumeBatch shared Claude account pin', async (t) => {
  const { q, lib, root, file } = fixture(t)
  const dir = mkdtempSync(join(tmpdir(), 'free-p4r2-claude-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const accountFile = join(dir, 'claude-account.txt')
  const authCallCountFile = join(dir, 'claude-auth-calls.txt')
  const switchAfterAuthCallFile = join(dir, 'claude-switch-after.txt')
  const delayAuthMsFile = join(dir, 'claude-delay-ms.txt')
  writeFileSync(accountFile, 'alice@example.org', 'utf8')
  writeFileSync(authCallCountFile, '0', 'utf8')
  writeFileSync(switchAfterAuthCallFile, '', 'utf8')
  writeFileSync(delayAuthMsFile, '0', 'utf8')

  const claudeExec = makeFakeClaudeCli(
    t,
    `
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'status') {
  const count = Number(fs.readFileSync(${JSON.stringify(authCallCountFile)}, 'utf8').trim() || '0') + 1;
  fs.writeFileSync(${JSON.stringify(authCallCountFile)}, String(count), 'utf8');
  const sw = fs.readFileSync(${JSON.stringify(switchAfterAuthCallFile)}, 'utf8').trim();
  if (sw) {
    const [nStr, nextEmail] = sw.split(':');
    if (count >= Number(nStr)) {
      fs.writeFileSync(${JSON.stringify(accountFile)}, nextEmail, 'utf8');
    }
  }
  const delayMs = Number(fs.readFileSync(${JSON.stringify(delayAuthMsFile)}, 'utf8').trim() || '0');
  const reply = () => {
    const email = fs.readFileSync(${JSON.stringify(accountFile)}, 'utf8').trim();
    process.stdout.write(JSON.stringify({ loggedIn: true, email, orgId: 'org-' + email }));
    process.exit(0);
  };
  if (delayMs > 0) setTimeout(reply, delayMs);
  else reply();
} else {
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify({ title: 'Extracted' }) }));
}
`,
  )

  const store = new Map<string, string>()
  const conns = new Connections(q, root, async (_svc, account) => ({
    async setPassword(s: string) { store.set(account, s) },
    async getPassword() { return store.get(account) ?? null },
    async deleteCredential() { return store.delete(account) },
  }))
  let blockWorker = false
  let releaseWorker: (() => void) | undefined
  const seenBatchPins: Array<string | undefined> = []
  const engine = new Engine(
    q,
    lib,
    async (claimed, _source, _signal, admissionPin) => {
      if (blockWorker) {
        await new Promise<void>(r => { releaseWorker = r })
      }
      if (admissionPin?.invalidated) throw Error('connection_changed')
      seenBatchPins.push(admissionPin?.claudeAccountPin?.fingerprint)
      q.publish(
        claimed,
        1,
        { answers: {}, snapshot: { records: [{ title: 'Done' }], values: [], coverage: { processingComplete: true } } },
        true,
      )
    },
    () => conns.getCodexAuthEpoch(),
    () => conns.getClaudeAuthEpoch(),
  )
  const httpServerUrl = await startHttpServer(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: { content: JSON.stringify({ intent: 'extract', focus: null }) },
          },
        ],
        usage: { prompt_tokens: 20, completion_tokens: 10 },
      }),
    )
  })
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
    undefined,
    undefined,
    undefined,
    undefined,
    claudeExec,
  )

  const idHttp = randomUUID()
  const idClaude = randomUUID()
  const idAltHttp = randomUUID()
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idHttp, name: 'HTTP Main', provider: 'openai-compatible', baseUrl: `${httpServerUrl}/v1`, hasKey: true },
        { id: idClaude, name: 'Claude Code', provider: 'claude-code', baseUrl: null, hasKey: false },
        { id: idAltHttp, name: 'HTTP Alt', provider: 'openai-compatible', baseUrl: `${httpServerUrl}/v1`, hasKey: true },
      ],
      routes: {
        interaction: { connectionId: idHttp, modelId: 'chat-model' },
        schemaSuggestion: { connectionId: idHttp, modelId: 'schema-model' },
      },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: idHttp, modelId: 'fields-model' },
      reasoning: { connectionId: idClaude, modelId: 'claude-sonnet-4-5' },
    },
    keys: [
      { connectionId: idHttp, key: 'sk-http-main-111', remember: true },
      { connectionId: idAltHttp, key: 'sk-http-alt-222', remember: false },
    ],
    removedKeys: [],
  })

  const proj = lib.create('P4R2 Control Project')
  const file2 = join(dir, 'doc2.pdf')
  writeFileSync(file2, '%PDF-1.6\nSecond distinct doc\n%%EOF')
  const src1 = await lib.importPDF(proj.id, file)
  const src2 = await lib.importPDF(proj.id, file2)
  const rev = (await ws.call('initializeSchemaRevision', {
    projectId: proj.id,
    name: 'Schema',
    definition,
  })) as { id: string }

  // --- P4R2-3: HTTP Chat/Schema/Fields + Claude Reasoning-only -> schemaChat mints extractToken -> account switch rejects admit & openBatchExtraction ---
  const fieldsTarget = conns.effectiveRouteTarget('fields')!
  const reasoningTarget = conns.effectiveRouteTarget('reasoning')!
  assert.equal(fieldsTarget.provider, 'openai-compatible')
  assert.equal(reasoningTarget.provider, 'claude-code')
  const chatResp = (await ws.call('schemaChat', {
    projectId: proj.id,
    message: 'Run extraction now',
    activeSourceRevisionId: src1.id,
    operationId: randomUUID(),
  })) as { kind: string; extractToken?: string }
  assert.equal(chatResp.kind, 'requested')
  assert.ok(chatResp.extractToken)
  writeFileSync(accountFile, 'bob@example.org', 'utf8')
  await assert.rejects(
    () =>
      ws.call('admit', {
        request: randomUUID(),
        projectId: proj.id,
        sourceIds: [src1.id],
        schemaId: rev.id,
        mode: 'single',
        target: fieldsTarget,
        reasoningTarget,
        extractToken: chatResp.extractToken,
      }),
    /connection_changed/,
    'P4R2-3: admit MUST fail closed when Claude reasoning-only account switches after schemaChat mints extractToken',
  )
  // Same check for openBatchExtraction
  const chatResp2 = (await ws.call('schemaChat', {
    projectId: proj.id,
    message: 'Run batch extraction',
    activeSourceRevisionId: src1.id,
    operationId: randomUUID(),
  })) as { kind: string; extractToken?: string }
  writeFileSync(accountFile, 'carol@example.org', 'utf8')
  await assert.rejects(
    () =>
      ws.call('openBatchExtraction', {
        projectId: proj.id,
        schemaRevisionId: rev.id,
        strategy: 'ARTICLE',
        sourceDocumentIds: [src1.documentId],
        target: fieldsTarget,
        reasoningTarget,
        extractToken: chatResp2.extractToken,
      }),
    /connection_changed/,
    'P4R2-3: openBatchExtraction MUST fail closed when Claude reasoning-only account switches after schemaChat',
  )

  // --- P4R2-1: state().jobs[] exposes controlVersion, confirmedOriginalTarget requires expectedSelectionId+expectedControlVersion, and concurrent adoptSelection fails with control_conflict ---
  writeFileSync(accountFile, 'alice@example.org', 'utf8')
  blockWorker = true
  const jobIds = (await ws.call('admit', {
    request: randomUUID(),
    projectId: proj.id,
    sourceIds: [src1.id],
    schemaId: rev.id,
    mode: 'single',
    target: fieldsTarget,
    reasoningTarget,
  })) as string[]
  const jid = jobIds[0]!
  await ws.call('control', { id: jid, intent: 'PAUSE' })
  blockWorker = false
  releaseWorker?.()
  await engine.idle()
  assert.equal(q.get(jid).state, 'paused')

  const st = (await ws.call('state', { projectId: proj.id })) as {
    jobs: Array<{ id: string; controlVersion: number; inputs: { selectionId: string } }>
  }
  const jobSummary = st.jobs.find(j => j.id === jid)!
  assert.equal(typeof jobSummary.controlVersion, 'number')
  assert.equal(jobSummary.controlVersion, q.get(jid).controlVersion)

  // Switch live fields route to idAltHttp so jid's original target differs from live route
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idHttp, name: 'HTTP Main', provider: 'openai-compatible', baseUrl: `${httpServerUrl}/v1`, hasKey: true },
        { id: idClaude, name: 'Claude Code', provider: 'claude-code', baseUrl: null, hasKey: false },
        { id: idAltHttp, name: 'HTTP Alt', provider: 'openai-compatible', baseUrl: `${httpServerUrl}/v1`, hasKey: true },
      ],
      routes: {
        interaction: { connectionId: idHttp, modelId: 'chat-model' },
        schemaSuggestion: { connectionId: idHttp, modelId: 'schema-model' },
      },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: idAltHttp, modelId: 'alt-model' },
      reasoning: { connectionId: idClaude, modelId: 'claude-sonnet-4-5' },
    },
    keys: [],
    removedKeys: [],
  })

  // Missing expectedSelectionId / expectedControlVersion MUST reject with control_conflict
  await assert.rejects(
    () => ws.call('resume', { id: jid, confirmedUnknown: false, confirmedOriginalTarget: true }),
    /control_conflict/,
  )
  // Concurrent stageSelection + adoptSelection during async Claude auth check MUST reject with control_conflict!
  const beforeRace = q.get(jid)
  writeFileSync(delayAuthMsFile, '120', 'utf8')
  const resumePromise = ws.call('resume', {
    id: jid,
    confirmedUnknown: false,
    confirmedOriginalTarget: true,
    expectedSelectionId: beforeRace.inputs.selectionId,
    expectedControlVersion: beforeRace.controlVersion,
  })
  // Mutate selection while resume is suspended on async Claude auth status!
  const staged = (await ws.call('durableSaveSelection', {
    id: jid,
    expectedControlVersion: beforeRace.controlVersion,
    schemaRevisionId: rev.id,
    target: conns.effectiveRouteTarget('fields')!,
  })) as { selectionId: string; controlVersion: number }
  await ws.call('durableAdoptSelection', {
    id: jid,
    expectedVersion: staged.controlVersion,
    selectionId: staged.selectionId,
    reprocessValueIds: [],
  })
  await assert.rejects(() => resumePromise, /control_conflict/, 'P4R2-1: concurrent adoptSelection during async resume must fail closed with control_conflict')
  writeFileSync(delayAuthMsFile, '0', 'utf8')
  assert.equal(q.get(jid).state, 'paused')
  await ws.call('control', { id: jid, intent: 'STOP' })
  await engine.idle()

  // --- P4R2-4: resumeBatch shares ONE Claude batch account pin and rejects mid-batch account switch ---
  // Create two paused Claude jobs
  const claudeLive = conns.effectiveRouteTarget('reasoning')!
  const altFieldsLive = conns.effectiveRouteTarget('fields')!
  blockWorker = true
  const b1 = ((await ws.call('admit', {
    request: randomUUID(),
    projectId: proj.id,
    sourceIds: [src1.id],
    schemaId: rev.id,
    mode: 'single',
    target: altFieldsLive,
    reasoningTarget: claudeLive,
  })) as string[])[0]!
  const b2 = ((await ws.call('admit', {
    request: randomUUID(),
    projectId: proj.id,
    sourceIds: [src2.id],
    schemaId: rev.id,
    mode: 'single',
    target: altFieldsLive,
    reasoningTarget: claudeLive,
  })) as string[])[0]!
  await ws.call('control', { id: b1, intent: 'PAUSE' })
  await ws.call('control', { id: b2, intent: 'PAUSE' })
  blockWorker = false
  releaseWorker?.()
  await engine.idle()
  assert.equal(q.get(b1).state, 'paused')
  assert.equal(q.get(b2).state, 'paused')

  // Switch Claude account from alice -> dave on auth status call #3 (right between member 1 and member 2!)
  writeFileSync(accountFile, 'alice@example.org', 'utf8')
  writeFileSync(authCallCountFile, '0', 'utf8')
  writeFileSync(switchAfterAuthCallFile, '3:dave@example.org', 'utf8')
  const batchRes = (await ws.call('resumeBatch', {
    items: [
      { id: b1, documentId: src1.documentId, confirmedUnknown: false },
      { id: b2, documentId: src2.documentId, confirmedUnknown: false },
    ],
  })) as { results: Array<{ id?: string; documentId?: string; ok: boolean; code?: string }> }
  writeFileSync(switchAfterAuthCallFile, '', 'utf8')
  await engine.idle()
  assert.equal(batchRes.results.length, 2)
  assert.equal(batchRes.results[0]!.ok, true, 'P4R2-4: member 1 should resume under initial Claude account')
  assert.equal(batchRes.results[1]!.ok, false, 'P4R2-4: member 2 MUST NOT silently resume after Claude account switched')
  assert.equal(batchRes.results[1]!.code, 'connection_changed')
  assert.equal(q.get(b2).state, 'paused', 'member 2 must remain paused after connection_changed')

  // Consistent account resumes cleanly via resumeBatch (also exercising documentId lookup & confirmUnknownCalls alias)
  const batchRes2 = (await ws.call('resumeBatch', {
    items: [{ id: b2, documentId: src2.documentId, confirmUnknownCalls: false }],
  })) as { results: Array<{ id?: string; documentId?: string; ok: boolean }> }
  await engine.idle()
  assert.equal(batchRes2.results[0]!.ok, true)
  assert.equal(q.get(b2).state, 'complete')

  // --- P4R2-2: Removing a connection invalidates queued pins AND forbids recreating the deleted UUID ---
  blockWorker = true
  const queuedBeforeDelete = ((await ws.call('admit', {
    request: randomUUID(),
    projectId: proj.id,
    sourceIds: [src1.id],
    schemaId: rev.id,
    mode: 'single',
    target: altFieldsLive,
    reasoningTarget: claudeLive,
  })) as string[])[0]!
  const queued2BeforeDelete = ((await ws.call('admit', {
    request: randomUUID(),
    projectId: proj.id,
    sourceIds: [src2.id],
    schemaId: rev.id,
    mode: 'single',
    target: altFieldsLive,
    reasoningTarget: claudeLive,
  })) as string[])[0]!
  // Remove idAltHttp via providerConfigApply
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idHttp, name: 'HTTP Main', provider: 'openai-compatible', baseUrl: `${httpServerUrl}/v1`, hasKey: true },
        { id: idClaude, name: 'Claude Code', provider: 'claude-code', baseUrl: null, hasKey: false },
      ],
      routes: {
        interaction: { connectionId: idHttp, modelId: 'chat-model' },
        schemaSuggestion: { connectionId: idHttp, modelId: 'schema-model' },
      },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: idHttp, modelId: 'fields-model' },
      reasoning: { connectionId: idClaude, modelId: 'claude-sonnet-4-5' },
    },
    keys: [],
    removedKeys: [],
  })
  assert.equal(engine.activeAdmissionPinCount, 0, 'P4R2-2: removed connection pins must purge raw keys immediately')
  assert.ok(engine.invalidatedAdmissionPinCount >= 2, 'P4R2-2: removed connection must leave invalidated tombstones for queued jobs')
  // Recreating the deleted connection UUID MUST reject with invalid_connection!
  await assert.rejects(
    () =>
      ws.call('providerConfigApply', {
        expectedConfigRevision: conns.getConfigRevision(),
        config: {
          connections: [
            { id: idHttp, name: 'HTTP Main', provider: 'openai-compatible', baseUrl: `${httpServerUrl}/v1`, hasKey: true },
            { id: idClaude, name: 'Claude Code', provider: 'claude-code', baseUrl: null, hasKey: false },
            { id: idAltHttp, name: 'Resurrected UUID', provider: 'openai-compatible', baseUrl: `${httpServerUrl}/v1`, hasKey: true },
          ],
          routes: {
            interaction: { connectionId: idHttp, modelId: 'chat-model' },
            schemaSuggestion: { connectionId: idHttp, modelId: 'schema-model' },
          },
          extractionModels: {},
          ingestionModels: {},
          extractionSettings: {},
        },
        extractionRoutes: {
          fields: { connectionId: idHttp, modelId: 'fields-model' },
          reasoning: { connectionId: idClaude, modelId: 'claude-sonnet-4-5' },
        },
        keys: [{ connectionId: idAltHttp, key: 'sk-resurrected-333', remember: false }],
        removedKeys: [],
      }),
    /invalid_connection/,
    'P4R2-2: deleted/revoked connection UUID must NEVER be reactivated',
  )
  blockWorker = false
  releaseWorker?.()
  await engine.idle()
  assert.equal(q.get(queuedBeforeDelete).state, 'failed')
  assert.equal(q.get(queuedBeforeDelete).error, 'connection_changed')
  assert.equal(q.get(queued2BeforeDelete).state, 'failed')
  assert.equal(q.get(queued2BeforeDelete).error, 'connection_changed')
})

test('P4R2-10, P4R2-12, P4R2-13, P4R2-14, P4R2-15: selective reprocess carry-forward on target-switch resume, pending selection preservation, full durable target metadata, and v6 legacy + member-verified batch replay', async (t) => {
  const { q, lib, root, file } = fixture(t)
  const dir = mkdtempSync(join(tmpdir(), 'free-p4r2-batch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file2 = join(dir, 'batch-doc2.pdf')
  writeFileSync(file2, '%PDF-1.6\nBatch doc 2\n%%EOF')

  const m = new Map<string, string>()
  const conns = new Connections(q, root, async (_svc, account) => ({
    async setPassword(s: string) { m.set(account, s) },
    async getPassword() { return m.get(account) ?? null },
    async deleteCredential() { return m.delete(account) },
  }))
  const engine = new Engine(q, lib, async (claimed) => {
    q.publish(
      claimed,
      1,
      {
        answers: {
          'k-title': { text: '{"title":"T1"}', inputTokens: 10, outputTokens: 5 },
          'k-author': { text: '{"author":"A1"}', inputTokens: 10, outputTokens: 5 },
        },
        snapshot: {
          records: [{ title: 'T1' }],
          values: [
            {
              id: 'val-title',
              recordId: 'rec-0',
              fieldId: definition.schemaNodes[0]!.id,
              path: ['records', 0, definition.schemaNodes[0]!.name],
              selectionId: claimed.inputs.selectionId,
              schemaRevisionId: claimed.inputs.schemaRevisionId,
              node: definition.schemaNodes[0],
              modelValue: 'T1',
              processing: 'saved',
              grounding: 'grounded',
              lineage: [],
              evidence: [],
            },
          ],
          coverage: { processingComplete: true },
        },
      },
      true,
    )
  })
  const ws = new Workspace(q, lib, conns, engine, new Reviews(q), async () => {}, render, async () => ({ ready: true }))

  const idA = randomUUID()
  const idB = randomUUID()
  const idC = randomUUID()
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idA, name: 'Fields A', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:18901/v1', hasKey: true },
        { id: idB, name: 'Reason B', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:18902/v1', hasKey: true },
        { id: idC, name: 'Reason C', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:18903/v1', hasKey: true },
      ],
      routes: {
        interaction: { connectionId: idA, modelId: 'fields-a' },
        schemaSuggestion: { connectionId: idA, modelId: 'fields-a' },
      },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: idA, modelId: 'fields-a' },
      reasoning: { connectionId: idB, modelId: 'reason-b' },
    },
    keys: [
      { connectionId: idA, key: 'sk-p4r2-a', remember: false },
      { connectionId: idB, key: 'sk-p4r2-b', remember: false },
      { connectionId: idC, key: 'sk-p4r2-c', remember: false },
    ],
    removedKeys: [],
  })
  // Give custom token limits to fields route so P4R2-13 and P4R2-15 can verify them!
  q.write(() => {
    q.db.prepare("UPDATE route SET contextTokens=65536, maxTokens=6144 WHERE role='fields'").run()
  })

  const proj = lib.create('P4R2 Durable Batch Project')
  const src1 = await lib.importPDF(proj.id, file)
  const src2 = await lib.importPDF(proj.id, file2)
  const catSchema = (await ws.call('initializeSchemaRevision', {
    projectId: proj.id,
    name: 'Catalog Schema',
    definition: { ...definition, recordScope: 'records' as const },
  })) as { id: string }
  q.write(() => {
    q.db.prepare('UPDATE schema_revision SET approved=1 WHERE id=?').run(catSchema.id)
  })

  const targetA = conns.effectiveRouteTarget('fields')!
  const targetB = conns.effectiveRouteTarget('reasoning')!
  assert.equal(targetA.contextTokens, 65536)
  assert.equal(targetA.maxTokens, 6144)

  const jobId = ((await ws.call('admit', {
    request: randomUUID(),
    projectId: proj.id,
    sourceIds: [src1.id],
    schemaId: catSchema.id,
    mode: 'single',
    target: targetA,
    reasoningTarget: targetB,
  })) as string[])[0]!
  await engine.idle()
  assert.equal(q.get(jobId).state, 'complete')

  // --- P4R2-13: durableHistory(summary:true) exposes full non-secret target metadata for fields and reasoning ---
  const histSummary = (await ws.call('durableHistory', { id: jobId, summary: true })) as {
    effective: Array<{
      id: string
      configuration: {
        models: {
          fields: Record<string, unknown>
          reasoning: Record<string, unknown>
        }
      }
    }>
  }
  assert.equal(histSummary.effective.length, 1)
  assert.deepEqual(histSummary.effective[0]!.configuration.models.fields, {
    id: targetA.id,
    provider: targetA.provider,
    model: targetA.model,
    baseUrl: targetA.baseUrl,
    credential: targetA.credential,
    contextTokens: 65536,
    maxTokens: 6144,
  })
  assert.deepEqual(histSummary.effective[0]!.configuration.models.reasoning, {
    id: targetB.id,
    provider: targetB.provider,
    model: targetB.model,
    baseUrl: targetB.baseUrl,
    credential: targetB.credential,
    contextTokens: targetB.contextTokens,
    maxTokens: targetB.maxTokens,
  })

  // --- P4R2-12: Staging A/B -> A/C and then changing ONLY catalogConcurrency preserves pending A/C (never reverts to B!) ---
  const targetC: Target = {
    id: idC,
    provider: 'openai-compatible',
    model: 'reason-c',
    baseUrl: 'http://127.0.0.1:18903/v1',
    contextTokens: 128_000,
    maxTokens: 8_192,
    credential: 'session',
  }
  const head1 = (await ws.call('durableRead', { id: jobId })) as { controlVersion: number }
  const staged1 = (await ws.call('durableSaveSelection', {
    id: jobId,
    expectedControlVersion: head1.controlVersion,
    schemaRevisionId: catSchema.id,
    target: targetA,
    reasoningTarget: targetC,
  })) as { selectionId: string; controlVersion: number }
  // Second save omits target & reasoningTarget, changing only catalogConcurrency!
  const staged2 = (await ws.call('durableSaveSelection', {
    id: jobId,
    expectedControlVersion: staged1.controlVersion,
    schemaRevisionId: catSchema.id,
    catalogConcurrency: 2,
  })) as { selectionId: string; controlVersion: number }
  const pendingSel = q.selection(jobId, staged2.selectionId)!
  assert.equal(pendingSel.inputs.target.id, idA)
  assert.equal(pendingSel.inputs.reasoningTarget?.id, idC, 'P4R2-12: omitted reasoningTarget must preserve staged pending target C, not revert to B')
  assert.equal(pendingSel.inputs.catalogConcurrency, 2)

  // --- P4R2-10: Adopting selective reprocessValueIds and then resuming with target switch preserves historicalSnapshot & reprocessValueIds ---
  const adopted = (await ws.call('durableAdoptSelection', {
    id: jobId,
    expectedVersion: staged2.controlVersion,
    selectionId: staged2.selectionId,
    reprocessValueIds: ['val-title'],
  })) as { selectionId: string; controlVersion: number }
  const adoptedSel = q.selection(jobId, adopted.selectionId)!
  assert.equal(adoptedSel.historicalSnapshot, 1)
  assert.deepEqual(adoptedSel.reprocessValueIds, ['val-title'])
  // Switch live reasoning route to C and resume jobId while explicitly passing targetA + targetB -> switches reasoning target creating a replacement selection!
  await ws.call('resume', {
    id: jobId,
    confirmedUnknown: false,
    target: targetA,
    reasoningTarget: targetB,
  })
  const switchedSel = q.selection(jobId, q.get(jobId).inputs.selectionId)!
  assert.notEqual(switchedSel.selectionId, adopted.selectionId)
  assert.equal(switchedSel.historicalSnapshot, 1, 'P4R2-10: target-switch resume MUST preserve historicalSnapshot')
  assert.deepEqual(switchedSel.reprocessValueIds, ['val-title'], 'P4R2-10: target-switch resume MUST preserve reprocessValueIds')
  const priorAnswers = q.allPriorAnswers(jobId, Math.max(switchedSel.historicalSnapshot, q.get(jobId).version), switchedSel.selectionId)
  assert.equal(priorAnswers['k-author']?.text, '{"author":"A1"}')
  await engine.idle()
  assert.equal(q.get(jobId).state, 'complete', `jobId state=${q.get(jobId).state} err=${q.get(jobId).error}`)
  // Configure single-target (no distinct reasoning) to test v6 legacy replay cleanly
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idA, name: 'Fields A', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:18901/v1', hasKey: true },
        { id: idB, name: 'Reason B', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:18902/v1', hasKey: true },
        { id: idC, name: 'Reason C', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:18903/v1', hasKey: true },
      ],
      routes: {
        interaction: { connectionId: idA, modelId: 'fields-a' },
        schemaSuggestion: { connectionId: idA, modelId: 'fields-a' },
      },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: idA, modelId: 'fields-a' },
      reasoning: null,
    },
    keys: [],
    removedKeys: [],
  })
  const liveFieldsSingle = conns.effectiveRouteTarget('fields')!
  const batch1 = (await ws.call('openBatchExtraction', {
    projectId: proj.id,
    schemaRevisionId: catSchema.id,
    strategy: 'CATALOG',
    sourceDocumentIds: [src1.documentId, src2.documentId],
    target: liveFieldsSingle,
  })) as { disposition: string; batchExtraction: { batchExtractionId: string; members: Array<{ extractionId: string }> } }
  await engine.idle()
  assert.equal(batch1.disposition, 'created')
  assert.ok(batch1.batchExtraction.batchExtractionId)

  // P4R2-14: Rewrite batch1's selectionDigest to legacy v6 format (targetId only, omitting full target object)
  const firstMemberInputs = q.get(batch1.batchExtraction.members[0]!.extractionId).inputs
  const legacyV6Digest = computeBatchSelectionDigest({
    projectId: proj.id,
    schemaRevisionId: catSchema.id,
    strategy: 'CATALOG',
    sourceRevisionIds: [src1.id, src2.id],
    options: firstMemberInputs.options,
    targetId: liveFieldsSingle.id,
    startPage: null,
    catalogConcurrency: 1,
  })
  q.write(() => {
    q.db.prepare('UPDATE batch_extraction SET selectionDigest=? WHERE id=?').run(legacyV6Digest, batch1.batchExtraction.batchExtractionId)
  })
  const batchV6Replay = (await ws.call('openBatchExtraction', {
    projectId: proj.id,
    schemaRevisionId: catSchema.id,
    strategy: 'CATALOG',
    sourceDocumentIds: [src1.documentId, src2.documentId],
    target: liveFieldsSingle,
  })) as { disposition: string; batchExtraction: { batchExtractionId: string } }
  assert.equal(batchV6Replay.disposition, 'replayed', 'P4R2-14: legacy v6 batch row with matching members MUST replay cleanly')
  assert.equal(batchV6Replay.batchExtraction.batchExtractionId, batch1.batchExtraction.batchExtractionId)

  // P4R2-15 (a): Changing member 1's start page keeps the original admission and the updated input history.
  const member1Id = batch1.batchExtraction.members[0]!.extractionId
  const m1Head = (await ws.call('durableRead', { id: member1Id })) as { controlVersion: number }
  const m1Staged = (await ws.call('durableSaveSelection', {
    id: member1Id,
    expectedControlVersion: m1Head.controlVersion,
    schemaRevisionId: catSchema.id,
    startPage: 2,
  })) as { selectionId: string; controlVersion: number }
  await ws.call('durableAdoptSelection', {
    id: member1Id,
    expectedVersion: m1Staged.controlVersion,
    selectionId: m1Staged.selectionId,
    reprocessValueIds: [],
  })
  // Complete a new cut with the adopted start page.
  await ws.call('resume', { id: member1Id, confirmedUnknown: false })
  await engine.idle()
  assert.equal(q.get(member1Id).state, 'complete')
  assert.equal(q.get(member1Id).inputs.startPage, 2)
  const batchAfterMemberDrift = (await ws.call('openBatchExtraction', {
    projectId: proj.id,
    schemaRevisionId: catSchema.id,
    strategy: 'CATALOG',
    sourceDocumentIds: [src1.documentId, src2.documentId],
    target: liveFieldsSingle,
  })) as { disposition: string; batchExtraction: { batchExtractionId: string } }
  await engine.idle()
  assert.equal(batchAfterMemberDrift.disposition, 'replayed')
  assert.equal(batchAfterMemberDrift.batchExtraction.batchExtractionId, batch1.batchExtraction.batchExtractionId)
  assert.equal(q.get(member1Id).inputs.startPage, 2)

  // P4R2-15 (b): Changing target token limits changes batch selectionDigest AND blocks false replay!
  q.write(() => {
    q.db.prepare("UPDATE route SET contextTokens=32768, maxTokens=4096 WHERE role='fields'").run()
  })
  const liveFieldsShrunk = conns.effectiveRouteTarget('fields')!
  assert.equal(liveFieldsShrunk.contextTokens, 32768)
  const batchAfterLimitsChange = (await ws.call('openBatchExtraction', {
    projectId: proj.id,
    schemaRevisionId: catSchema.id,
    strategy: 'CATALOG',
    sourceDocumentIds: [src1.documentId, src2.documentId],
    target: liveFieldsShrunk,
  })) as { disposition: string; batchExtraction: { batchExtractionId: string } }
  await engine.idle()
  assert.equal(batchAfterLimitsChange.disposition, 'created', 'P4R2-15: changing route contextTokens/maxTokens MUST block false batch replay')
  assert.notEqual(batchAfterLimitsChange.batchExtraction.batchExtractionId, batchAfterMemberDrift.batchExtraction.batchExtractionId)
})

test('P4R3-1, P4R3-2, P4R3-17: Claude auth after async verify & sync guard, individual-identity-only fingerprint, and strict structured-output mechanism refusal classifiers', async (t) => {
  resetTransportCapabilityCaches()
  const dir = mkdtempSync(join(tmpdir(), 'free-p4r3-claude-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // --- P4R3-1: beforeRetry runs BEFORE final Claude auth check; switching account during beforeRetry rejects without spawning completion ---
  const accountFile = join(dir, 'acct.txt')
  const logFile = join(dir, 'events.log')
  writeFileSync(accountFile, 'alice@example.org', 'utf8')
  writeFileSync(logFile, '', 'utf8')
  const claudeExec = makeFakeClaudeCli(
    t,
    `
import { readFileSync, appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'status') {
  const email = readFileSync(${JSON.stringify(accountFile)}, 'utf8').trim();
  appendFileSync(${JSON.stringify(logFile)}, 'auth:' + email + '\\n', 'utf8');
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'oauth', email, orgId: 'org-1' }));
  process.exit(0);
}
appendFileSync(${JSON.stringify(logFile)}, 'generate\\n', 'utf8');
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify({ title: 'Bad' }), usage: { input_tokens: 10, output_tokens: 5 } }));
`,
  )
  const initialStatus = await checkClaudeAuthStatus(AbortSignal.timeout(10_000), claudeExec)
  assert.equal(initialStatus.state, 'authenticated')
  assert.ok(initialStatus.accountFingerprint)
  writeFileSync(logFile, '', 'utf8')
  const pin = { fingerprint: initialStatus.accountFingerprint }
  await assert.rejects(
    () =>
      complete(
        {
          providerId: 'claude-code',
          id: 'claude-sonnet-4-5',
          baseUrl: 'claude://local',
          contextTokens: 200_000,
          maxTokens: 16_384,
          claudeAccountPin: pin,
        },
        SIMPLE_REQ,
        AbortSignal.timeout(10_000),
        undefined,
        async () => {
          // Simulate serialized keychain wait during which external Claude account switches Alice -> Bob!
          await new Promise((r) => setTimeout(r, 15))
          writeFileSync(accountFile, 'bob@example.org', 'utf8')
        },
        claudeExec,
      ),
    /connection_changed/,
    'P4R3-1: switching Claude account during async beforeRetry MUST reject before spawning completion',
  )
  const events1 = await import('node:fs').then((m) => m.readFileSync(logFile, 'utf8'))
  assert.equal(events1.includes('generate'), false, 'P4R3-1: claude completion subprocess must NOT spawn after account switch')
  assert.ok(events1.includes('auth:bob@example.org'), 'P4R3-1: final auth check must run AFTER beforeRetry')

  // Synchronous verifySync guard right after auth check must also abort before spawning completion
  writeFileSync(accountFile, 'alice@example.org', 'utf8')
  writeFileSync(logFile, '', 'utf8')
  await assert.rejects(
    () =>
      complete(
        {
          providerId: 'claude-code',
          id: 'claude-sonnet-4-5',
          baseUrl: 'claude://local',
          contextTokens: 200_000,
          maxTokens: 16_384,
          claudeAccountPin: {
            fingerprint: initialStatus.accountFingerprint,
            verifySync: () => {
              throw Error('connection_changed')
            },
          },
        },
        SIMPLE_REQ,
        AbortSignal.timeout(10_000),
        undefined,
        undefined,
        claudeExec,
      ),
    /connection_changed/,
  )
  const events2 = await import('node:fs').then((m) => m.readFileSync(logFile, 'utf8'))
  assert.equal(events2.includes('generate'), false, 'P4R3-1: verifySync failure must block spawn')

  // --- P4R3-2: Org-only Claude auth status MUST fail closed (cannot stand in for individual account identity) ---
  const claudeOrgOnly = makeFakeClaudeCli(
    t,
    `
process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'oauth', orgId: 'org-shared', storedLoginOrganizationUuid: 'org-uuid-1' }));
`,
  )
  const orgOnlyStatus = await checkClaudeAuthStatus(AbortSignal.timeout(10_000), claudeOrgOnly)
  assert.equal(orgOnlyStatus.state, 'error', 'P4R3-2: orgId / storedLoginOrganizationUuid alone must NOT authenticate')

  // Two individual users in the SAME org produce distinct fingerprints
  writeFileSync(accountFile, 'user1@example.org', 'utf8')
  const stUser1 = await checkClaudeAuthStatus(AbortSignal.timeout(10_000), claudeExec)
  writeFileSync(accountFile, 'user2@example.org', 'utf8')
  const stUser2 = await checkClaudeAuthStatus(AbortSignal.timeout(10_000), claudeExec)
  assert.equal(stUser1.state, 'authenticated')
  assert.equal(stUser2.state, 'authenticated')
  assert.notEqual(stUser1.accountFingerprint, stUser2.accountFingerprint)

  // --- P4R3-17: All 4 exact Codex validation failures return false / null and NEVER trigger prompt-only fallback ---
  assert.equal(isExplicitOllamaStructuredUnsupported('Unsupported JSON schema type: object'), false)
  assert.equal(isExplicitGoogleStructuredUnsupported('unsupported responseJsonSchema type STRING'), false)
  assert.equal(isExplicitAnthropicToolUnsupported('unsupported tools format: expected array'), false)
  assert.equal(
    classifyHttp4xxError(
      JSON.stringify({ error: { message: 'Invalid parameter response_format: missing required property name' } }),
    ),
    null,
  )

  // Mocked Ollama returning "Unsupported JSON schema type: object" must NOT retry prompt-only or poison capability cache!
  let ollamaCalls = 0
  const ollamaUrl = await startHttpServer(t, (_req, res) => {
    ollamaCalls += 1
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'Unsupported JSON schema type: object' }))
  })
  const ollamaCfg: ModelConfig = {
    providerId: 'ollama',
    id: 'qwen-p4r3-17',
    baseUrl: ollamaUrl,
    contextTokens: 128_000,
    maxTokens: 8_192,
  }
  await assert.rejects(() => complete(ollamaCfg, SIMPLE_REQ), /incompatible_schema/)
  assert.equal(ollamaCalls, 1, 'P4R3-17: Ollama schema type error must NOT fall back to prompt-only')
  await assert.rejects(() => complete(ollamaCfg, SIMPLE_REQ), /incompatible_schema/)
  assert.equal(ollamaCalls, 2, 'P4R3-17: capability cache must NOT be poisoned')
})

test('P4R3-7, P4R3-8, P4R3-9, P4R3-10, P4R3-11, P4R3-14: idempotent URL canonicalization, fresh serialized addConnection screening, ambiguous keychain rollback, journaled v1->v2 migration, no probeRoutes, and planned-route Catalog validation', async (t) => {
  const { q, lib, root } = fixture(t)
  const store = new Map<string, string>()
  let storeThenThrowOnSet: ((acct: string) => boolean) | null = null
  let failDeleteFor: ((acct: string) => boolean) | null = null
  const makeEntry = async (_svc: string, account: string) => ({
    async setPassword(secret: string) {
      store.set(account, secret)
      if (storeThenThrowOnSet?.(account)) {
        throw Error('simulated_ambiguous_set_failure')
      }
    },
    async getPassword() {
      return store.get(account) ?? null
    },
    async deleteCredential() {
      if (failDeleteFor?.(account)) {
        throw Error('simulated_delete_failure')
      }
      return store.delete(account)
    },
  })
  const conns = new Connections(q, root, makeEntry)
  const engine = new Engine(q, lib, async (claimed) => {
    q.publish(
      claimed,
      1,
      { answers: {}, snapshot: { records: [{ title: 'OK' }], values: [], coverage: { processingComplete: true } } },
      true,
    )
  })
  const ws = new Workspace(q, lib, conns, engine, new Reviews(q), async () => {}, render, async () => ({ ready: true }))

  // --- P4R3-10: Escaped URLs (%c3%a9 and %2D) canonicalize idempotently and never break listConnections / providerConfigLoad / validateConfig ---
  const idCafe = randomUUID()
  const idGate = randomUUID()
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idCafe, name: 'Lowercase Escaped', provider: 'openai-compatible', baseUrl: 'https://example.test/caf%c3%a9/v1', hasKey: true },
        { id: idGate, name: 'Unreserved Escaped', provider: 'openai-compatible', baseUrl: 'https://example.test/gate%2Dway/v1', hasKey: false },
      ],
      routes: {
        interaction: { connectionId: idCafe, modelId: 'gpt-4o-mini' },
        schemaSuggestion: null,
      },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: idCafe, modelId: 'gpt-4o-mini' },
      reasoning: null,
    },
    keys: [{ connectionId: idCafe, key: 'sk-p4r3-cafe-v1', remember: true }],
    removedKeys: [],
  })
  const listed = conns.listConnections()
  const cafeRow = listed.find((c) => c.id === idCafe)!
  const gateRow = listed.find((c) => c.id === idGate)!
  assert.equal(cafeRow.baseUrl, 'https://example.test/caf%C3%A9/v1', 'P4R3-10: lowercase %c3%a9 must canonicalize to uppercase %C3%A9')
  assert.equal(gateRow.baseUrl, 'https://example.test/gate-way/v1', 'P4R3-10: unreserved %2D must canonicalize to literal -')
  validateConfig(await conns.load(conns.routeTarget('fields')!))
  const loadedCfg = (await ws.call('providerConfigLoad', {})) as { config: { connections: Array<{ id: string; baseUrl: string | null }> } }
  assert.equal(loadedCfg.config.connections.find((c) => c.id === idCafe)?.baseUrl, 'https://example.test/caf%C3%A9/v1')

  // Simulate an ALREADY-COMMITTED legacy affected row (`%c3%a9` & `%2D` directly in SQLite) -> listConnections & load STILL succeed!
  q.write(() => {
    q.db.prepare('UPDATE connection SET baseUrl=? WHERE id=?').run('https://example.test/caf%c3%a9/v1', idCafe)
    q.db.prepare('UPDATE connection SET baseUrl=? WHERE id=?').run('https://example.test/gate%2Dway/v1', idGate)
  })
  const legacyRead = conns.listConnections()
  assert.equal(legacyRead.find((c) => c.id === idCafe)?.baseUrl, 'https://example.test/caf%C3%A9/v1')
  assert.equal(legacyRead.find((c) => c.id === idGate)?.baseUrl, 'https://example.test/gate-way/v1')
  assert.equal((await conns.load(conns.routeTarget('fields')!)).apiKey, 'sk-p4r3-cafe-v1')
  // Restore canonical rows cleanly via Apply
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idCafe, name: 'Lowercase Escaped', provider: 'openai-compatible', baseUrl: 'https://example.test/caf%C3%A9/v1', hasKey: true },
        { id: idGate, name: 'Unreserved Escaped', provider: 'openai-compatible', baseUrl: 'https://example.test/gate-way/v1', hasKey: false },
      ],
      routes: {
        interaction: { connectionId: idCafe, modelId: 'gpt-4o-mini' },
        schemaSuggestion: null,
      },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: idCafe, modelId: 'gpt-4o-mini' },
      reasoning: null,
    },
    keys: [],
    removedKeys: [],
  })

  // --- P4R3-11: probeRoutes is removed from providerConfigApplyParams (cannot fail Apply post-commit) ---
  await assert.rejects(
    () =>
      ws.call('providerConfigApply', {
        expectedConfigRevision: conns.getConfigRevision(),
        config: {
          connections: [
            { id: idCafe, name: 'Lowercase Escaped', provider: 'openai-compatible', baseUrl: 'https://example.test/caf%C3%A9/v1', hasKey: true },
          ],
          routes: { interaction: null, schemaSuggestion: null },
          extractionModels: {},
          ingestionModels: {},
          extractionSettings: {},
        },
        keys: [],
        removedKeys: [],
        probeRoutes: true,
      }),
    /Unrecognized key|probeRoutes/i,
  )

  // --- P4R3-7 (a): Externally rotated remembered key B (while A is cached) MUST be caught by addConnection ---
  const existingAcct = [...store.keys()][0]!
  store.set(existingAcct, 'sk-p4r3-externally-rotated-B')
  await assert.rejects(
    () =>
      ws.call('addConnection', {
        provider: 'ollama',
        model: 'leak-sk-p4r3-externally-rotated-B',
      }),
    /secret_in_message/,
    'P4R3-7: addConnection MUST freshly screen remembered keychain secrets even when older key was cached',
  )

  // --- P4R3-7 (b): Concurrent addConnection calls serialize screening so K cannot leak into a parallel connection ---
  const [r1, r2] = await Promise.allSettled([
    ws.call('addConnection', {
      provider: 'openai',
      model: 'gpt-4o-mini',
      apiKey: 'sk-p4r3-concurrent-secret-K',
      remember: false,
    }),
    ws.call('addConnection', {
      provider: 'ollama',
      name: 'Contains sk-p4r3-concurrent-secret-K',
      model: 'llama3.2',
    }),
  ])
  assert.equal(r1.status, 'fulfilled')
  assert.equal(r2.status, 'rejected')
  assert.match(String(r2.reason), /secret_in_message/, 'P4R3-7: concurrent addConnection must serialize secret screening')

  // --- P4R3-8: Ambiguous keychain setPassword (writes secret then rejects) rolls back staged credential AND retains recovery record if delete fails ---
  const keysBeforeAmbiguous = [...store.keys()]
  assert.equal(keysBeforeAmbiguous.length, 1)
  storeThenThrowOnSet = () => true
  // Case 1: Rollback delete succeeds -> 0 orphans immediately!
  await assert.rejects(
    () =>
      ws.call('providerConfigApply', {
        expectedConfigRevision: conns.getConfigRevision(),
        config: {
          connections: [
            { id: idCafe, name: 'Lowercase Escaped', provider: 'openai-compatible', baseUrl: 'https://example.test/caf%C3%A9/v1', hasKey: true },
          ],
          routes: { interaction: { connectionId: idCafe, modelId: 'gpt-4o-mini' }, schemaSuggestion: null },
          extractionModels: {},
          ingestionModels: {},
          extractionSettings: {},
        },
        extractionRoutes: { fields: { connectionId: idCafe, modelId: 'gpt-4o-mini' }, reasoning: null },
        keys: [{ connectionId: idCafe, key: 'sk-p4r3-ambiguous-1', remember: true }],
        removedKeys: [],
      }),
    /keyring_unavailable/,
  )
  assert.deepEqual([...store.keys()], keysBeforeAmbiguous, 'P4R3-8: ambiguous setPassword failure must roll back attempted staged key')

  // Case 2: Both setPassword AND rollback delete fail -> staged account stays durably recorded and is deleted by startup recovery!
  failDeleteFor = (acct) => !keysBeforeAmbiguous.includes(acct)
  await assert.rejects(
    () =>
      ws.call('providerConfigApply', {
        expectedConfigRevision: conns.getConfigRevision(),
        config: {
          connections: [
            { id: idCafe, name: 'Lowercase Escaped', provider: 'openai-compatible', baseUrl: 'https://example.test/caf%C3%A9/v1', hasKey: true },
          ],
          routes: { interaction: { connectionId: idCafe, modelId: 'gpt-4o-mini' }, schemaSuggestion: null },
          extractionModels: {},
          ingestionModels: {},
          extractionSettings: {},
        },
        extractionRoutes: { fields: { connectionId: idCafe, modelId: 'gpt-4o-mini' }, reasoning: null },
        keys: [{ connectionId: idCafe, key: 'sk-p4r3-ambiguous-2', remember: true }],
        removedKeys: [],
      }),
    /keyring_unavailable/,
  )
  assert.equal(store.size, 2, 'ambiguous write left an un-deleted staged account while keychain delete failed')
  storeThenThrowOnSet = null
  failDeleteFor = null
  await conns.recoverPendingKeychainCleanup()
  assert.deepEqual([...store.keys()], keysBeforeAmbiguous, 'P4R3-8: startup recovery MUST delete ambiguously staged key via retained pending record')

  // --- P4R3-9: Lazy v1->v2 migration journals old v1 deletion AND removal/endpoint change cleans up both v1 and ungenerated v2 ---
  const idLegacy1 = randomUUID()
  const profileRow = q.db.prepare('SELECT profile FROM connection LIMIT 1').get() as { profile: string }
  const prof = profileRow.profile
  q.write(() => {
    q.db
      .prepare(
        `INSERT INTO connection(profile,id,name,provider,baseUrl,credential,keyBinding,legacyModel,state)
         VALUES(?,?,?,?,?, 'remembered', 'v1-model', 'legacy-m1', 'active')`,
      )
      .run(prof, idLegacy1, 'Legacy V1 A', 'openai-compatible', 'https://legacy1.example/v1')
  })
  // Seed legacy v1 keychain entry
  const v1Acct1 = connectionKeyringAccount(prof, {
    id: idLegacy1,
    provider: 'openai-compatible',
    baseUrl: 'https://legacy1.example/v1',
    model: 'legacy-m1',
  })
  store.set(v1Acct1, 'sk-legacy-v1-a')
  // Fail delete on v1Acct1 during lazy v1->v2 load!
  failDeleteFor = (acct) => acct === v1Acct1
  const leg1Target = conns.list().find((t) => t.id === idLegacy1)!
  const loadedLeg1 = await conns.load(leg1Target)
  assert.equal(loadedLeg1.apiKey, 'sk-legacy-v1-a')
  assert.equal(store.has(v1Acct1), true, 'v1 delete failed during lazy migration')
  // Now change endpoint (which clears legacyModel -> null!) while v1Acct1 is still in store
  failDeleteFor = null
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idCafe, name: 'Lowercase Escaped', provider: 'openai-compatible', baseUrl: 'https://example.test/caf%C3%A9/v1', hasKey: true },
        { id: idLegacy1, name: 'Legacy V1 A Rebased', provider: 'openai-compatible', baseUrl: 'https://legacy1-new.example/v1', hasKey: true },
      ],
      routes: { interaction: { connectionId: idCafe, modelId: 'gpt-4o-mini' }, schemaSuggestion: null },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: { fields: { connectionId: idCafe, modelId: 'gpt-4o-mini' }, reasoning: null },
    keys: [{ connectionId: idLegacy1, key: 'sk-legacy-rebased-new', remember: true }],
    removedKeys: [],
  })
  assert.equal(store.has(v1Acct1), false, 'P4R3-9 (a): journaled v1 account MUST be deleted even after endpoint rebase clears legacyModel')

  // P4R3-9 (b): Lazy v1->v2 writes ungenerated v2 copy, fails before SQLite commits -> removal cleans BOTH v1 and ungenerated v2!
  const idLegacy2 = randomUUID()
  q.write(() => {
    q.db
      .prepare(
        `INSERT INTO connection(profile,id,name,provider,baseUrl,credential,keyBinding,legacyModel,state)
         VALUES(?,?,?,?,?, 'remembered', 'v1-model', 'legacy-m2', 'active')`,
      )
      .run(prof, idLegacy2, 'Legacy V1 B', 'openai-compatible', 'https://legacy2.example/v1')
  })
  const v1Acct2 = connectionKeyringAccount(prof, {
    id: idLegacy2,
    provider: 'openai-compatible',
    baseUrl: 'https://legacy2.example/v1',
    model: 'legacy-m2',
  })
  const v2Ungenerated2 = connectionKeyringAccountV2(prof, {
    id: idLegacy2,
    provider: 'openai-compatible',
    baseUrl: 'https://legacy2.example/v1',
  })
  store.set(v1Acct2, 'sk-legacy-v1-b')
  store.set(v2Ungenerated2, 'sk-legacy-v1-b')
  // Remove idLegacy2 via Apply (it still has keyBinding='v1-model' and no gen!)
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idCafe, name: 'Lowercase Escaped', provider: 'openai-compatible', baseUrl: 'https://example.test/caf%C3%A9/v1', hasKey: true },
      ],
      routes: { interaction: { connectionId: idCafe, modelId: 'gpt-4o-mini' }, schemaSuggestion: null },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: { fields: { connectionId: idCafe, modelId: 'gpt-4o-mini' }, reasoning: null },
    keys: [],
    removedKeys: [],
  })
  assert.equal(store.has(v1Acct2), false, 'P4R3-9 (b): v1 account must be deleted on removal')
  assert.equal(store.has(v2Ungenerated2), false, 'P4R3-9 (b): ungenerated v2 copy must ALSO be deleted on removal')

  // --- P4R3-14: Catalog budget validated against FINAL planned route limits (migrated Chat limits preserved onto Fields/Reasoning) ---
  // Set migrated smaller limits (32768 / 8192) on `interaction` route for (idCafe, 'migrated-small-chat')
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idCafe, name: 'Lowercase Escaped', provider: 'openai-compatible', baseUrl: 'https://example.test/caf%C3%A9/v1', hasKey: true },
      ],
      routes: { interaction: { connectionId: idCafe, modelId: 'migrated-small-chat' }, schemaSuggestion: null },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: { fields: null, reasoning: null },
    keys: [],
    removedKeys: [],
  })
  q.write(() => {
    q.db
      .prepare("UPDATE route SET contextTokens=32768, maxTokens=8192 WHERE profile=? AND role='interaction'")
      .run(prof)
  })
  // Assigning that migrated Chat model to fields & reasoning with Catalog output_tokens=12000 (> 8192) MUST reject BEFORE committing!
  const storeCountBeforeBudgetReject = store.size
  await assert.rejects(
    () =>
      ws.call('providerConfigApply', {
        expectedConfigRevision: conns.getConfigRevision(),
        config: {
          connections: [
            { id: idCafe, name: 'Lowercase Escaped', provider: 'openai-compatible', baseUrl: 'https://example.test/caf%C3%A9/v1', hasKey: true },
          ],
          routes: { interaction: { connectionId: idCafe, modelId: 'migrated-small-chat' }, schemaSuggestion: null },
          extractionModels: {},
          ingestionModels: {},
          extractionSettings: { catalog: { unified: { output_tokens: 12_000 } } },
        },
        extractionRoutes: {
          fields: { connectionId: idCafe, modelId: 'migrated-small-chat' },
          reasoning: { connectionId: idCafe, modelId: 'migrated-small-chat' },
        },
        keys: [{ connectionId: idCafe, key: 'sk-must-not-be-staged', remember: true }],
        removedKeys: [],
      }),
    /selection_invalid/,
    'P4R3-14: Apply MUST validate Catalog output_tokens against final planned migrated limits (8192) before staging keys',
  )
  assert.equal(store.size, storeCountBeforeBudgetReject, 'P4R3-14: rejected Catalog budget must NOT stage credentials')
})

test('P4R3-3, P4R3-4, P4R3-5, P4R3-13: refuse late Claude continuation token after failed pre-auth, enforce expectedReasoningTarget, resumeBatch session & per-connection HTTP pinning, and paged batch dedup beyond 50 different admissions', async (t) => {
  const { q, lib, root, file } = fixture(t)
  const dir = mkdtempSync(join(tmpdir(), 'free-p4r3-batch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file2 = join(dir, 'doc2.pdf')
  writeFileSync(file2, '%PDF-1.6\nSecond P4R3 doc\n%%EOF')

  const claudeModeFile = join(dir, 'claude-mode.txt')
  const authHitsFile = join(dir, 'claude-auth-hits.txt')
  writeFileSync(claudeModeFile, 'fail', 'utf8')
  writeFileSync(authHitsFile, '0', 'utf8')
  const claudeExec = makeFakeClaudeCli(
    t,
    `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'status') {
  const hits = Number(readFileSync(${JSON.stringify(authHitsFile)}, 'utf8').trim() || '0') + 1;
  writeFileSync(${JSON.stringify(authHitsFile)}, String(hits), 'utf8');
  const mode = readFileSync(${JSON.stringify(claudeModeFile)}, 'utf8').trim();
  if (mode === 'fail') {
    process.stderr.write('transient claude cli crash');
    process.exit(1);
  }
  const email = mode.startsWith('ok:') ? mode.slice(3) : 'alice@example.org';
  const finish = () => {
    process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'oauth', email, orgId: 'org-1' }));
    process.exit(0);
  };
  if (mode.startsWith('gate:')) {
    const [, targetStr, hitFile, goFile] = mode.split('|');
    if (hits === Number(targetStr)) {
      writeFileSync(hitFile, '1', 'utf8');
      const poll = () => {
        if (existsSync(goFile)) finish();
        else setTimeout(poll, 10);
      };
      poll();
    } else {
      finish();
    }
  } else {
    finish();
  }
} else {
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify({ title: 'OK' }), usage: { input_tokens: 10, output_tokens: 5 } }));
}
`,
  )

  let nextHttpIntent: 'extract' | 'question' = 'extract'
  let onClassifyHook: (() => void) | null = null
  const httpServerUrl = await startHttpServer(t, (_req, res, bodyText) => {
    if (bodyText.includes('classify the message')) {
      onClassifyHook?.()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ intent: nextHttpIntent, focus: null }) } }],
          usage: { prompt_tokens: 20, completion_tokens: 10 },
        }),
      )
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ answer: 'Pure HTTP answer.' }) } }],
        usage: { prompt_tokens: 20, completion_tokens: 10 },
      }),
    )
  })

  const store = new Map<string, string>()
  const conns = new Connections(q, root, async (_svc, account) => ({
    async setPassword(s: string) { store.set(account, s) },
    async getPassword() { return store.get(account) ?? null },
    async deleteCredential() { return store.delete(account) },
  }))
  let blockWorker = false
  let releaseWorker: (() => void) | undefined
  const engine = new Engine(
    q,
    lib,
    async (claimed, _src, _sig, admissionPin) => {
      if (blockWorker) {
        await new Promise<void>((r) => { releaseWorker = r })
      }
      if (admissionPin?.invalidated) throw Error('connection_changed')
      q.publish(
        claimed,
        1,
        { answers: {}, snapshot: { records: [{ title: 'OK' }], values: [], coverage: { processingComplete: true } } },
        true,
      )
    },
    () => conns.getCodexAuthEpoch(),
    (tPin) => conns.snapshotConfig(tPin),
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
    undefined,
    undefined,
    undefined,
    undefined,
    claudeExec,
  )

  const idHttpSession = randomUUID()
  const idHttpRem = randomUUID()
  const idClaude = randomUUID()
  const idReasonAlt = randomUUID()
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idHttpSession, name: 'HTTP Session', provider: 'openai-compatible', baseUrl: `${httpServerUrl}/v1`, hasKey: true },
        { id: idHttpRem, name: 'HTTP Remembered', provider: 'openai-compatible', baseUrl: `${httpServerUrl}/v1`, hasKey: true },
        { id: idClaude, name: 'Claude Code', provider: 'claude-code', baseUrl: null, hasKey: false },
        { id: idReasonAlt, name: 'Alt Reason HTTP', provider: 'openai-compatible', baseUrl: `${httpServerUrl}/v1`, hasKey: true },
      ],
      routes: {
        interaction: { connectionId: idHttpSession, modelId: 'chat-m1' },
        schemaSuggestion: { connectionId: idHttpSession, modelId: 'schema-m1' },
      },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: idHttpSession, modelId: 'fields-m1' },
      reasoning: { connectionId: idClaude, modelId: 'claude-sonnet-4-5' },
    },
    keys: [
      { connectionId: idHttpSession, key: 'sk-session-A', remember: false },
      { connectionId: idHttpRem, key: 'sk-rem-A', remember: true },
      { connectionId: idReasonAlt, key: 'sk-alt-A', remember: false },
    ],
    removedKeys: [],
  })

  const proj = lib.create('P4R3 Control Project')
  const src1 = await lib.importPDF(proj.id, file)
  const src2 = await lib.importPDF(proj.id, file2)
  const rev = (await ws.call('initializeSchemaRevision', {
    projectId: proj.id,
    name: 'Schema',
    definition,
  })) as { id: string }

  // --- P4R3-3: Failed eager Claude auth before classify MUST refuse late continuation-token pinning even if Claude comes online during classify! ---
  writeFileSync(claudeModeFile, 'fail', 'utf8')
  nextHttpIntent = 'extract'
  // During HTTP classify, flip Claude auth online as Account B!
  onClassifyHook = () => {
    writeFileSync(claudeModeFile, 'ok:bob@example.org', 'utf8')
  }
  await assert.rejects(
    () =>
      ws.call('schemaChat', {
        projectId: proj.id,
        message: 'Extract now',
        activeSourceRevisionId: src1.id,
        operationId: randomUUID(),
      }),
    /provider_unavailable/,
    'P4R3-3: schemaChat MUST NOT late-pin Claude account B after pre-classification Claude auth failed',
  )
  onClassifyHook = null

  // Pure HTTP question STILL succeeds cleanly when Claude auth fails transiently!
  writeFileSync(claudeModeFile, 'fail', 'utf8')
  nextHttpIntent = 'question'
  const qRes = (await ws.call('schemaChat', {
    projectId: proj.id,
    message: 'What is in this document?',
    activeSourceRevisionId: src1.id,
    operationId: randomUUID(),
  })) as { kind: string; answer?: string }
  assert.equal(qRes.kind, 'answer')
  assert.equal(qRes.answer, 'Pure HTTP answer.')

  // --- P4R3-4: expectedReasoningTarget mismatch rejects both schemaChat and non-direct editSchema with connection_changed ---
  writeFileSync(claudeModeFile, 'ok:alice@example.org', 'utf8')
  const staleReasoningTarget: Target = {
    id: idReasonAlt,
    provider: 'openai-compatible',
    model: 'alt-reason',
    baseUrl: `${httpServerUrl}/v1`,
    contextTokens: 128_000,
    maxTokens: 8_192,
    credential: 'session',
  }
  await assert.rejects(
    () =>
      ws.call('schemaChat', {
        projectId: proj.id,
        message: 'Extract now',
        activeSourceRevisionId: src1.id,
        expectedReasoningTarget: staleReasoningTarget,
        operationId: randomUUID(),
      }),
    /connection_changed/,
    'P4R3-4: schemaChat must reject stale expectedReasoningTarget',
  )
  await assert.rejects(
    () =>
      ws.call('editSchema', {
        projectId: proj.id,
        instruction: 'Add date field',
        currentSchema: definition,
        expectedReasoningTarget: staleReasoningTarget,
        operationId: randomUUID(),
      }),
    /connection_changed/,
    'P4R3-4: non-direct editSchema must reject stale expectedReasoningTarget',
  )

  // --- P4R3-5 (a): resumeBatch with session-key HTTP Fields + Claude Reasoning rejects member 2 if HTTP session key rotates during member 2's Claude auth await ---
  const sessionFields = conns.effectiveRouteTarget('fields')!
  const claudeReason = conns.effectiveRouteTarget('reasoning')!
  blockWorker = true
  const sJob1 = ((await ws.call('admit', {
    request: randomUUID(),
    projectId: proj.id,
    sourceIds: [src1.id],
    schemaId: rev.id,
    mode: 'single',
    target: sessionFields,
    reasoningTarget: claudeReason,
  })) as string[])[0]!
  const sJob2 = ((await ws.call('admit', {
    request: randomUUID(),
    projectId: proj.id,
    sourceIds: [src2.id],
    schemaId: rev.id,
    mode: 'single',
    target: sessionFields,
    reasoningTarget: claudeReason,
  })) as string[])[0]!
  await ws.call('control', { id: sJob1, intent: 'PAUSE' })
  await ws.call('control', { id: sJob2, intent: 'PAUSE' })
  blockWorker = false
  releaseWorker?.()
  await engine.idle()

  const waitForFile = async (p: string) => {
    const deadline = performance.now() + 10_000
    while (!existsSync(p)) {
      if (performance.now() > deadline) throw Error(`Timed out waiting for gate file ${p}`)
      await new Promise((r) => setTimeout(r, 10))
    }
  }
  // Deterministically gate Claude auth on invocation #3 (member 2) so member 1 finishes with sk-session-A
  // and we rotate sk-session-A -> sk-session-B cleanly before member 2 completes its auth check!
  const sessHitFile = join(root, 'sess-gate-hit')
  const sessGoFile = join(root, 'sess-gate-go')
  writeFileSync(authHitsFile, '0', 'utf8')
  writeFileSync(claudeModeFile, `gate:|3|${sessHitFile}|${sessGoFile}`, 'utf8')
  const resumeBatchPromise = ws.call('resumeBatch', {
    items: [
      { id: sJob1, documentId: src1.documentId, confirmedUnknown: false },
      { id: sJob2, documentId: src2.documentId, confirmedUnknown: false },
    ],
  }) as Promise<{ results: Array<{ id?: string; ok: boolean; code?: string }> }>
  await waitForFile(sessHitFile)
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idHttpSession, name: 'HTTP Session', provider: 'openai-compatible', baseUrl: `${httpServerUrl}/v1`, hasKey: true },
        { id: idHttpRem, name: 'HTTP Remembered', provider: 'openai-compatible', baseUrl: `${httpServerUrl}/v1`, hasKey: true },
        { id: idClaude, name: 'Claude Code', provider: 'claude-code', baseUrl: null, hasKey: false },
        { id: idReasonAlt, name: 'Alt Reason HTTP', provider: 'openai-compatible', baseUrl: `${httpServerUrl}/v1`, hasKey: true },
      ],
      routes: {
        interaction: { connectionId: idHttpSession, modelId: 'chat-m1' },
        schemaSuggestion: { connectionId: idHttpSession, modelId: 'schema-m1' },
      },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: idHttpSession, modelId: 'fields-m1' },
      reasoning: { connectionId: idClaude, modelId: 'claude-sonnet-4-5' },
    },
    keys: [{ connectionId: idHttpSession, key: 'sk-session-B-rotated', remember: false }],
    removedKeys: [],
  })
  writeFileSync(sessGoFile, '1', 'utf8')
  const batchSessRes = await resumeBatchPromise
  writeFileSync(claudeModeFile, 'ok:alice@example.org', 'utf8')
  await engine.idle()
  assert.equal(batchSessRes.results[0]!.ok, true, 'P4R3-5 (a): member 1 should succeed with initial session key')
  assert.equal(batchSessRes.results[1]!.ok, false, 'P4R3-5 (a): member 2 MUST reject with connection_changed when HTTP session key rotated mid-batch')
  assert.equal(batchSessRes.results[1]!.code, 'connection_changed')
  await ws.call('durableCommand', {
    id: sJob2,
    commandId: randomUUID(),
    expectedVersion: q.get(sJob2).controlVersion,
    action: 'stop',
  })
  if (q.get(sJob1).state !== 'complete' && q.get(sJob1).state !== 'stopped') {
    await ws.call('durableCommand', {
      id: sJob1,
      commandId: randomUUID(),
      expectedVersion: q.get(sJob1).controlVersion,
      action: 'stop',
    })
  }
  await engine.idle()

  // --- P4R3-5 (b): Remembered HTTP jobs using DIFFERENT models on the SAME connectionId share ONE connection-level credential pin ---
  // Configure idHttpRem on fields (model-1), admit jM1 on src1; switch route to model-2 on same idHttpRem, admit jM2 on src2!
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idHttpSession, name: 'HTTP Session', provider: 'openai-compatible', baseUrl: `${httpServerUrl}/v1`, hasKey: true },
        { id: idHttpRem, name: 'HTTP Remembered', provider: 'openai-compatible', baseUrl: `${httpServerUrl}/v1`, hasKey: true },
        { id: idClaude, name: 'Claude Code', provider: 'claude-code', baseUrl: null, hasKey: false },
        { id: idReasonAlt, name: 'Alt Reason HTTP', provider: 'openai-compatible', baseUrl: `${httpServerUrl}/v1`, hasKey: true },
      ],
      routes: {
        interaction: { connectionId: idHttpRem, modelId: 'model-1' },
        schemaSuggestion: null,
      },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: idHttpRem, modelId: 'model-1' },
      reasoning: { connectionId: idClaude, modelId: 'claude-sonnet-4-5' },
    },
    keys: [],
    removedKeys: [],
  })
  const remTargetM1 = conns.effectiveRouteTarget('fields')!
  blockWorker = true
  const mJob1 = ((await ws.call('admit', {
    request: randomUUID(),
    projectId: proj.id,
    sourceIds: [src1.id],
    schemaId: rev.id,
    mode: 'single',
    target: remTargetM1,
    reasoningTarget: claudeReason,
  })) as string[])[0]!
  await ws.call('control', { id: mJob1, intent: 'PAUSE' })
  blockWorker = false
  releaseWorker?.()
  await engine.idle()

  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idHttpSession, name: 'HTTP Session', provider: 'openai-compatible', baseUrl: `${httpServerUrl}/v1`, hasKey: true },
        { id: idHttpRem, name: 'HTTP Remembered', provider: 'openai-compatible', baseUrl: `${httpServerUrl}/v1`, hasKey: true },
        { id: idClaude, name: 'Claude Code', provider: 'claude-code', baseUrl: null, hasKey: false },
        { id: idReasonAlt, name: 'Alt Reason HTTP', provider: 'openai-compatible', baseUrl: `${httpServerUrl}/v1`, hasKey: true },
      ],
      routes: {
        interaction: { connectionId: idHttpRem, modelId: 'model-2' },
        schemaSuggestion: null,
      },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: idHttpRem, modelId: 'model-2' },
      reasoning: { connectionId: idClaude, modelId: 'claude-sonnet-4-5' },
    },
    keys: [],
    removedKeys: [],
  })
  const remTargetM2 = conns.effectiveRouteTarget('fields')!
  blockWorker = true
  const mJob2 = ((await ws.call('admit', {
    request: randomUUID(),
    projectId: proj.id,
    sourceIds: [src2.id],
    schemaId: rev.id,
    mode: 'single',
    target: remTargetM2,
    reasoningTarget: claudeReason,
  })) as string[])[0]!
  await ws.call('control', { id: mJob2, intent: 'PAUSE' })
  blockWorker = false
  releaseWorker?.()
  await engine.idle()

  const remKeyAcct = [...store.keys()][0]!
  const remHitFile = join(root, 'rem-gate-hit')
  const remGoFile = join(root, 'rem-gate-go')
  writeFileSync(authHitsFile, '0', 'utf8')
  writeFileSync(claudeModeFile, `gate:|3|${remHitFile}|${remGoFile}`, 'utf8')
  const m1Head = q.get(mJob1)
  const remBatchPromise = ws.call('resumeBatch', {
    items: [
      {
        id: mJob1,
        documentId: src1.documentId,
        confirmedUnknown: false,
        confirmedOriginalTarget: true,
        expectedSelectionId: m1Head.inputs.selectionId,
        expectedControlVersion: m1Head.controlVersion,
      },
      { id: mJob2, documentId: src2.documentId, confirmedUnknown: false },
    ],
  }) as Promise<{ results: Array<{ id?: string; ok: boolean; code?: string }> }>
  // Deterministically rotate the remembered key in OS keychain right before member 2 finishes its auth check!
  await waitForFile(remHitFile)
  store.set(remKeyAcct, 'sk-rem-B-rotated-externally')
  writeFileSync(remGoFile, '1', 'utf8')
  const remBatchRes = await remBatchPromise
  writeFileSync(claudeModeFile, 'ok:alice@example.org', 'utf8')
  await engine.idle()
  assert.equal(remBatchRes.results[0]!.ok, true, 'P4R3-5 (b): member 1 should succeed with initial remembered key')
  assert.equal(remBatchRes.results[1]!.ok, false, 'P4R3-5 (b): remembered key rotation on same connectionId MUST reject member 2 even with a different modelId')
  assert.equal(remBatchRes.results[1]!.code, 'connection_changed')
  await ws.call('durableCommand', {
    id: mJob2,
    commandId: randomUUID(),
    expectedVersion: q.get(mJob2).controlVersion,
    action: 'stop',
  })
  if (q.get(mJob1).state !== 'complete' && q.get(mJob1).state !== 'stopped') {
    await ws.call('durableCommand', {
      id: mJob1,
      commandId: randomUUID(),
      expectedVersion: q.get(mJob1).controlVersion,
      action: 'stop',
    })
  }
  await engine.idle()

  // --- P4R3-13: Page past newer admissions with a different starting page ---
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idHttpSession, name: 'HTTP Session', provider: 'openai-compatible', baseUrl: `${httpServerUrl}/v1`, hasKey: true },
      ],
      routes: { interaction: { connectionId: idHttpSession, modelId: 'fields-m1' }, schemaSuggestion: null },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: { fields: { connectionId: idHttpSession, modelId: 'fields-m1' }, reasoning: null },
    keys: [],
    removedKeys: [],
  })
  const catRev = (await ws.call('initializeSchemaRevision', {
    projectId: proj.id,
    name: 'Paged Batch Catalog',
    definition: { ...definition, recordScope: 'records' as const },
  })) as { id: string }
  q.write(() => {
    q.db.prepare('UPDATE schema_revision SET approved=1 WHERE id=?').run(catRev.id)
  })
  const batchTarget = conns.effectiveRouteTarget('fields')!
  const originalBatch = (await ws.call('openBatchExtraction', {
    projectId: proj.id,
    schemaRevisionId: catRev.id,
    strategy: 'CATALOG',
    sourceDocumentIds: [src1.documentId],
    target: batchTarget,
  })) as { disposition: string; batchExtraction: { batchExtractionId: string; members: Array<{ extractionId: string }> } }
  await engine.idle()
  assert.equal(originalBatch.disposition, 'created')

  // More than a page of distinct admissions on the same document. The original
  // request must still reach its own batch without paying for another extraction.
  for (let i = 0; i < 51; i++) {
    await ws.call('openBatchExtraction', {
      projectId: proj.id,
      schemaRevisionId: catRev.id,
      strategy: 'CATALOG',
      sourceDocumentIds: [src1.documentId],
      startPage: 2,
      force: true,
      target: batchTarget,
    })
    await engine.idle()
  }

  const replayedOld = (await ws.call('openBatchExtraction', {
    projectId: proj.id,
    schemaRevisionId: catRev.id,
    strategy: 'CATALOG',
    sourceDocumentIds: [src1.documentId],
    target: batchTarget,
  })) as { disposition: string; batchExtraction: { batchExtractionId: string } }
  assert.equal(replayedOld.disposition, 'replayed')
  assert.equal(replayedOld.batchExtraction.batchExtractionId, originalBatch.batchExtraction.batchExtractionId)
})

test('P4R4-1, P4R4-2, P4R4-16, P4R4-17: shared Claude temp cwd without async rm gap, sync assignment check on assistant/probe, and strict message-extracted refusal classifiers', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'free-p4r4-a-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cwdLogFile = join(root, 'claude-cwds.log')
  const compHitsFile = join(root, 'claude-comp-hits.txt')
  const gateHitFile = join(root, 'claude-gate-hit')
  const gateGoFile = join(root, 'claude-gate-go')
  const gateEnabledFile = join(root, 'claude-gate-enabled')
  writeFileSync(cwdLogFile, '', 'utf8')
  writeFileSync(compHitsFile, '0', 'utf8')
  writeFileSync(gateEnabledFile, '0', 'utf8')

  const claudeExec = makeFakeClaudeCli(
    t,
    `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'status') {
  appendFileSync(${JSON.stringify(cwdLogFile)}, 'auth:' + process.cwd() + '\\n', 'utf8');
  const finish = () => {
    process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'oauth', email: 'alice@example.org', orgId: 'org-1' }));
    process.exit(0);
  };
  if (readFileSync(${JSON.stringify(gateEnabledFile)}, 'utf8').trim() === '1') {
    writeFileSync(${JSON.stringify(gateHitFile)}, '1', 'utf8');
    const poll = () => {
      if (existsSync(${JSON.stringify(gateGoFile)})) finish();
      else setTimeout(poll, 10);
    };
    poll();
  } else {
    finish();
  }
} else {
  appendFileSync(${JSON.stringify(cwdLogFile)}, 'comp:' + process.cwd() + '\\n', 'utf8');
  const n = Number(readFileSync(${JSON.stringify(compHitsFile)}, 'utf8').trim() || '0') + 1;
  writeFileSync(${JSON.stringify(compHitsFile)}, String(n), 'utf8');
  process.stdout.write(JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: JSON.stringify({ intent: 'question', focus: null }),
    usage: { input_tokens: 10, output_tokens: 5 },
  }));
}
`,
  )

  // --- P4R4-1: claudeCode() reuses its completion temp dir for checkClaudeAuthStatus (zero rm(cwd) gap before spawn) ---
  await complete(
    {
      providerId: 'claude-code',
      id: 'claude-sonnet-4-5',
      baseUrl: 'claude://local',
      contextTokens: 200_000,
      maxTokens: 8192,
      claudeAccountPin: {},
    },
    { stage: 'chat', system: 'Return JSON', user: 'Hi', responseFormat: 'json_object', max_tokens: 128 },
    undefined,
    undefined,
    undefined,
    claudeExec,
  )
  const cwdLines = readFileSync(cwdLogFile, 'utf8').trim().split(/\r?\n/)
  assert.equal(cwdLines.length, 2)
  assert.ok(cwdLines[0]!.startsWith('auth:') && cwdLines[1]!.startsWith('comp:'))
  assert.equal(
    cwdLines[0]!.slice(5),
    cwdLines[1]!.slice(5),
    'P4R4-1: final auth check MUST reuse the completion temp directory so zero async rm(cwd) occurs before spawn()',
  )

  // --- P4R4-2: SchemaAssistant AND probe() run synchronous assignment/config verification right before spawning claude ---
  const waitForFile = async (p: string) => {
    const deadline = performance.now() + 10_000
    while (!existsSync(p)) {
      if (performance.now() > deadline) throw Error(`Timed out waiting for ${p}`)
      await new Promise((r) => setTimeout(r, 10))
    }
  }
  const { root: fixRoot, q, lib } = fixture(t)
  const conns = new Connections(q, fixRoot, async () => ({
    async setPassword() {},
    async getPassword() { return null },
    async deleteCredential() { return true },
  }))
  const engine = new Engine(
    q,
    lib,
    async () => {},
    () => conns.getCodexAuthEpoch(),
    (tPin) => conns.snapshotConfig(tPin),
    () => conns.getClaudeAuthEpoch(),
  )
  const boundComplete: typeof complete = (cfg, req, sig, ex, br) => complete(cfg, req, sig, ex, br, claudeExec)
  const ws = new Workspace(
    q,
    lib,
    conns,
    engine,
    new Reviews(q),
    (cfg, beforeRetry) => probe(cfg, undefined, boundComplete, beforeRetry),
    render,
    async () => ({ ready: true }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    boundComplete,
    undefined,
    undefined,
    undefined,
    claudeExec,
  )
  const proj = lib.create('P4R4-2 Project')
  const claudeTarget = await conns.add({ provider: 'claude-code', model: 'claude-sonnet-4-5', name: 'Claude' })
  conns.assign({ chat: claudeTarget.id, schema: claudeTarget.id, extract: claudeTarget.id })

  // 2a: Unassign Claude Chat WHILE `claude auth status` is running during schemaChat -> MUST abort BEFORE spawning `claude -p`!
  writeFileSync(compHitsFile, '0', 'utf8')
  writeFileSync(gateEnabledFile, '1', 'utf8')
  const chatPromise = ws.call('schemaChat', {
    projectId: proj.id,
    message: 'Summarize confidential manuscript.',
    expectedTarget: claudeTarget,
    operationId: randomUUID(),
  })
  // Note: Workspace runs eager pre-auth first, then SchemaAssistant runs pinClaudeAccount, then claudeCode runs final auth check.
  // Release first 2 pre-auth calls immediately? Wait: better yet, gate ONLY after eager pre-auth completes by watching auth hits!
  // Let's wait for hit 1, then release by replacing gateEnabledFile=0? No: let's simply release gateGoFile for pre-auth and re-gate!
  await waitForFile(gateHitFile)
  // On hit 1 (eager pre-auth in workspace.ts), release it; then immediately test SchemaAssistant direct call with 1 auth call!
  writeFileSync(gateGoFile, '1', 'utf8')
  await chatPromise.catch(() => {})
  rmSync(gateHitFile, { force: true })
  rmSync(gateGoFile, { force: true })

  // Direct SchemaAssistant test with exact 1-step deterministic gate during final `claudeCode()` auth subprocess:
  let assignedChat: Target | undefined = claudeTarget
  const { SchemaAssistant } = await import('../src/schema-assistant.ts')
  const assistant = new SchemaAssistant({
    documentMarkdown: async () => null,
    loadExtraction: async () => null,
    resolveTarget: () => assignedChat,
    loadConnection: async (tgt) => conns.load(tgt),
    snapshotConnection: (tgt) => conns.snapshotConfig(tgt),
    getClaudeAuthEpoch: () => conns.getClaudeAuthEpoch(),
    complete: boundComplete,
  })
  writeFileSync(compHitsFile, '0', 'utf8')
  writeFileSync(gateEnabledFile, '1', 'utf8')
  const saPromise = assistant.schemaChat({
    projectId: proj.id,
    message: 'Confidential question while Chat route is removed mid-auth',
    expectedTargets: { chat: claudeTarget },
    operationId: randomUUID(),
  })
  await waitForFile(gateHitFile)
  // Remove the Chat assignment WHILE final `claude auth status` is running!
  assignedChat = undefined
  writeFileSync(gateGoFile, '1', 'utf8')
  await assert.rejects(saPromise, (err: Error) => err.message === 'connection_changed')
  assert.equal(
    Number(readFileSync(compHitsFile, 'utf8').trim()),
    0,
    'P4R4-2: SchemaAssistant MUST NOT spawn claude -p after Chat assignment was removed during final auth check',
  )

  // 2b: Same mid-auth removal guard on Workspace `probe`!
  rmSync(gateHitFile, { force: true })
  rmSync(gateGoFile, { force: true })
  writeFileSync(compHitsFile, '0', 'utf8')
  writeFileSync(gateEnabledFile, '1', 'utf8')
  const probePromise = ws.call('probe', { id: claudeTarget.id })
  await waitForFile(gateHitFile)
  await conns.forget(claudeTarget.id)
  writeFileSync(gateGoFile, '1', 'utf8')
  await assert.rejects(probePromise, (err: Error) => err.message === 'connection_changed')
  assert.equal(
    Number(readFileSync(compHitsFile, 'utf8').trim()),
    0,
    'P4R4-2: Claude probe MUST NOT spawn claude -p after connection was forgotten during final auth check',
  )
  writeFileSync(gateEnabledFile, '0', 'utf8')

  // --- P4R4-16: Schema validation errors & conditional shape restrictions MUST NOT trigger fallback or poison cache ---
  assert.equal(
    classifyHttp4xxError(JSON.stringify({ error: { message: 'Invalid parameter response_format, name is required' } })),
    null,
    'P4R4-16: OpenAI-compat property diagnostic must return null',
  )
  assert.equal(
    isExplicitOllamaStructuredUnsupported(JSON.stringify({ error: 'Unsupported JSON schema for top-level arrays' })),
    false,
    'P4R4-16: Ollama top-level array schema restriction must return false',
  )
  assert.equal(
    isExplicitGoogleStructuredUnsupported(JSON.stringify({ error: { message: 'unsupported responseJsonSchema with nested objects' } })),
    false,
    'P4R4-16: Google nested-objects schema restriction must return false',
  )
  assert.equal(
    isExplicitAnthropicToolUnsupported(JSON.stringify({ error: { message: 'tools are not supported with duplicate names' } })),
    false,
    'P4R4-16: Anthropic duplicate-names tool validation error must return false',
  )

  // End-to-end mocked Ollama probe with schema-shape error MUST NOT retry prompt-only or poison cache!
  resetTransportCapabilityCaches()
  const ollamaHits: Array<Record<string, unknown>> = []
  const ollamaUrl = await startHttpServer(t, (_req, res, bodyText) => {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>
    ollamaHits.push(parsed)
    if (parsed.format) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Unsupported JSON schema for top-level arrays' }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ message: { content: '{}' }, done_reason: 'stop', prompt_eval_count: 10, eval_count: 5 }))
  })
  const ollamaShapeCfg: ModelConfig = {
    providerId: 'ollama',
    id: 'p4r4-16-ollama-shape',
    baseUrl: ollamaUrl,
    contextTokens: 32_768,
    maxTokens: 4096,
  }
  await assert.rejects(() => probe(ollamaShapeCfg), (err: Error) => err.message === 'incompatible_schema')
  assert.equal(ollamaHits.length, 1, 'P4R4-16: Ollama probe must NOT retry prompt-only on schema-shape error')
  await assert.rejects(() => probe(ollamaShapeCfg), (err: Error) => err.message === 'incompatible_schema')
  assert.equal(ollamaHits.length, 2)
  assert.ok(ollamaHits[1]!.format, 'P4R4-16: second Ollama probe must still send native format (cache not poisoned)')

  // --- P4R4-17: Explicit structured-output refusal inside JSON envelope MUST trigger prompt-only fallback ---
  assert.equal(
    isExplicitOllamaStructuredUnsupported('{"error":"Unsupported JSON schema"}'),
    true,
    'P4R4-17: JSON-enveloped Ollama refusal without trailing punctuation must classify as unsupported',
  )
  resetTransportCapabilityCaches()
  const ollamaFallbackHits: Array<Record<string, unknown>> = []
  const ollamaFallbackUrl = await startHttpServer(t, (_req, res, bodyText) => {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>
    ollamaFallbackHits.push(parsed)
    if (parsed.format) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end('{"error":"Unsupported JSON schema"}')
      return
    }
    const sysText = String((parsed.messages as Array<{ content: string }>)[0]!.content)
    const m = /"enum":\["([^"]+)"\]/.exec(sysText)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        done: true,
        message: { content: JSON.stringify({ title: 'Atlante', check: m?.[1] ?? '' }) },
        done_reason: 'stop',
        prompt_eval_count: 40,
        eval_count: 12,
      }),
    )
  })
  await probe({
    providerId: 'ollama',
    id: 'p4r4-17-ollama-json-envelope',
    baseUrl: ollamaFallbackUrl,
    contextTokens: 32_768,
    maxTokens: 4096,
  })
  assert.equal(ollamaFallbackHits.length, 2, 'P4R4-17: Ollama probe must fall back to prompt-only on {"error":"Unsupported JSON schema"}')
  assert.ok(ollamaFallbackHits[0]!.format)
  assert.equal(ollamaFallbackHits[1]!.format, undefined)
})

test('P4R4-3, P4R4-4, P4R4-5, P4R4-6, P4R4-7, P4R4-10, P4R4-11, P4R4-12, P4R4-14, P4R4-18: configRevision conflict, destination-checked reauth, fail-closed screening, escaped URL preservation/rekey, %3B dispatch, Setup budget & separate-Reasoning, historical Article pin, and Linux persistent keyring', async (t) => {
  const { root, q, lib, file } = fixture(t)

  const store = new Map<string, string>()
  let keyringLocked = false
  let persistenceStatus: 'available' | 'locked' | 'missing' = 'available'
  let delayNextSetPassword: (() => Promise<void>) | null = null
  const makeEntry = async (_svc: string, account: string) => ({
    async setPassword(v: string) {
      if (keyringLocked) throw Error('keyring locked')
      if (delayNextSetPassword) {
        const wait = delayNextSetPassword
        delayNextSetPassword = null
        await wait()
      }
      store.set(account, v)
    },
    async getPassword() {
      if (keyringLocked) throw Error('keyring locked')
      return store.get(account) ?? null
    },
    async deleteCredential() {
      if (keyringLocked) throw Error('keyring locked')
      return store.delete(account)
    },
  })
  const conns = new Connections(q, root, makeEntry, async () => persistenceStatus)
  const engine = new Engine(q, lib, async () => {})
  const ws = new Workspace(q, lib, conns, engine, new Reviews(q), async () => {}, render, async () => ({ ready: true }))

  // --- P4R4-7: Reserved percent-encoding (%3B) is preserved byte-for-byte across canonicalizer AND actual HTTP dispatch ---
  const reservedCanon = canonicalizeProviderBaseUrl('openai-compatible', 'https://example.test/tenant%3bblue/v1')
  assert.deepEqual(reservedCanon, { ok: true, baseUrl: 'https://example.test/tenant%3Bblue/v1' })
  const seenPaths: string[] = []
  const gwUrl = await startHttpServer(t, (req, res) => {
    seenPaths.push(req.url ?? '')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ ok: true }) } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
    )
  })
  const reservedTarget = await conns.add({
    provider: 'openai-compatible',
    baseUrl: `${gwUrl}/tenant%3Bblue/v1`,
    model: 'demo-m',
  })
  assert.equal(reservedTarget.baseUrl, `${gwUrl}/tenant%3Bblue/v1`)
  await complete(
    await conns.load(reservedTarget),
    { stage: 'chat', system: 'JSON', user: 'Hi', responseFormat: 'json_object', max_tokens: 64 },
  )
  assert.equal(
    seenPaths[0],
    '/tenant%3Bblue/v1/chat/completions',
    'P4R4-7: HTTP dispatch MUST preserve %3B and never decode it into literal semicolon ;',
  )
  await conns.forget(reservedTarget.id)

  // --- P4R4-3: Stale configuration editor with old expectedConfigRevision MUST reject with config_conflict ---
  const idA = randomUUID()
  const idB = randomUUID()
  const load0 = (await ws.call('providerConfigLoad', {})) as { configRevision: number; keychainAvailable: boolean }
  assert.equal(load0.keychainAvailable, true)
  const staleRev = load0.configRevision
  await ws.call('providerConfigApply', {
    expectedConfigRevision: staleRev,
    config: {
      connections: [
        { id: idA, name: 'Conn A', provider: 'openai', baseUrl: null, hasKey: true },
        { id: idB, name: 'Conn B', provider: 'anthropic', baseUrl: null, hasKey: true },
      ],
      routes: { interaction: { connectionId: idA, modelId: 'gpt-4o-mini' }, schemaSuggestion: null },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    keys: [
      { connectionId: idA, key: 'sk-conn-a-1111111', remember: true },
      { connectionId: idB, key: 'sk-conn-b-2222222', remember: true },
    ],
    removedKeys: [],
  })
  // Stale editor (doesn't know about B, still carries staleRev) tries to rename A -> MUST reject config_conflict and keep B!
  await assert.rejects(
    () =>
      ws.call('providerConfigApply', {
        expectedConfigRevision: staleRev,
        config: {
          connections: [{ id: idA, name: 'Conn A Renamed', provider: 'openai', baseUrl: null, hasKey: true }],
          routes: { interaction: { connectionId: idA, modelId: 'gpt-4o-mini' }, schemaSuggestion: null },
          extractionModels: {},
          ingestionModels: {},
          extractionSettings: {},
        },
        keys: [],
        removedKeys: [],
      }),
    (err: Error) => err.message === 'config_conflict',
    'P4R4-3: stale expectedConfigRevision must reject with config_conflict before removing B',
  )
  assert.ok(conns.listConnections().some((c) => c.id === idB), 'P4R4-3: newly saved connection B must survive stale Apply')
  assert.equal((await conns.loadConnectionSecret(idB)).apiKey, 'sk-conn-b-2222222')

  // --- P4R4-4: Session restoration rejects endpoint mismatch inside serialized queue behind Apply ---
  const idSess = randomUUID()
  const load1 = (await ws.call('providerConfigLoad', {})) as { configRevision: number }
  await ws.call('providerConfigApply', {
    expectedConfigRevision: load1.configRevision,
    config: {
      connections: [
        { id: idA, name: 'Conn A', provider: 'openai', baseUrl: null, hasKey: true },
        { id: idB, name: 'Conn B', provider: 'anthropic', baseUrl: null, hasKey: true },
        { id: idSess, name: 'Session GW', provider: 'openai-compatible', baseUrl: 'https://a.example.test/v1', hasKey: true },
      ],
      routes: { interaction: { connectionId: idA, modelId: 'gpt-4o-mini' }, schemaSuggestion: null },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    keys: [{ connectionId: idSess, key: 'sk-sess-init-3333', remember: false }],
    removedKeys: [],
  })
  // Simulate restart (fresh Connections clears in-memory session key)
  const conns2 = new Connections(q, root, makeEntry, async () => persistenceStatus)
  const ws2 = new Workspace(q, lib, conns2, engine, new Reviews(q), async () => {}, render, async () => ({ ready: true }))
  // Delay Apply that moves idSess from https://a.example.test/v1 -> https://b.example.test/v1 while updating idA's remembered key
  let releaseSetPwd!: () => void
  const setPwdStarted = new Promise<void>((r) => {
    delayNextSetPassword = () => {
      r()
      return new Promise<void>((done) => { releaseSetPwd = done })
    }
  })
  const load2 = (await ws2.call('providerConfigLoad', {})) as { configRevision: number }
  const moveApply = ws2.call('providerConfigApply', {
    expectedConfigRevision: load2.configRevision,
    config: {
      connections: [
        { id: idA, name: 'Conn A', provider: 'openai', baseUrl: null, hasKey: true },
        { id: idB, name: 'Conn B', provider: 'anthropic', baseUrl: null, hasKey: true },
        { id: idSess, name: 'Session GW', provider: 'openai-compatible', baseUrl: 'https://b.example.test/v1', hasKey: true },
      ],
      routes: { interaction: { connectionId: idA, modelId: 'gpt-4o-mini' }, schemaSuggestion: null },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    keys: [{ connectionId: idA, key: 'sk-conn-a-rotated-4444', remember: true }],
    removedKeys: [],
  })
  await setPwdStarted
  // Queue stale session restoration for endpoint A behind the in-flight Apply moving it to B!
  const staleReauth = ws2.call('reauthorize', {
    connectionId: idSess,
    apiKey: 'sk-for-endpoint-a-only',
    expectedProvider: 'openai-compatible',
    expectedBaseUrl: 'https://a.example.test/v1',
  })
  releaseSetPwd()
  await moveApply
  await assert.rejects(
    staleReauth,
    (err: Error) => err.message === 'connection_changed',
    'P4R4-4: stale session restore for endpoint A must reject with connection_changed after Apply moved connection to B',
  )
  assert.equal(conns2.keyStates()[idSess]!.hasKey, false, 'P4R4-4: key for A must NOT be bound to B')
  // Restoring with matching destination B succeeds cleanly!
  await ws2.call('reauthorize', {
    connectionId: idSess,
    apiKey: 'sk-for-endpoint-b-only',
    expectedProvider: 'openai-compatible',
    expectedBaseUrl: 'https://b.example.test/v1',
  })
  assert.equal(conns2.keyStates()[idSess]!.hasKey, true)

  // --- P4R4-5: (1) Locked keychain with remembered connection fails closed on Setup addConnection; (2) canonicalized key-in-URL rejected ---
  // Prime cache with idB's secret, rotate externally in keychain, then lock keychain!
  await conns2.loadConnectionSecret(idB)
  for (const [k, v] of store.entries()) {
    if (v === 'sk-conn-b-2222222') store.set(k, 'sk-ext-rotated-secret-B')
  }
  keyringLocked = true
  await assert.rejects(
    () =>
      ws2.call('addConnection', {
        provider: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'sk-ext-rotated-secret-B',
      }),
    (err: Error) => err.message === 'keyring_unavailable',
    'P4R4-5 (1): Setup addConnection MUST fail closed when remembered keys cannot be freshly screened',
  )
  keyringLocked = false
  await assert.rejects(
    () =>
      ws2.call('addConnection', {
        provider: 'openai-compatible',
        baseUrl: 'https://example.test/gate%2Dway/v1',
        model: 'demo-m',
        apiKey: 'gate-way',
      }),
    (err: Error) => err.message === 'invalid_connection',
    'P4R4-5 (2): newly submitted key matching final canonicalized URL (gate%2Dway -> gate-way) MUST be rejected',
  )

  // --- P4R4-6 & P4R4-10: Escaped legacy rows (%2D and /gateway/%63hat/completions) survive rename-only Apply & load cleanly ---
  const idEscaped = randomUUID()
  const idEscSuffix = randomUUID()
  const rawEscUrl = 'https://example.test/gate%2Dway/v1'
  const rawEscAcct = connectionKeyringAccountV2(
    createHash('sha256').update(root).digest('hex'),
    { id: idEscaped, provider: 'openai-compatible', baseUrl: rawEscUrl },
  )
  store.set(rawEscAcct, 'sk-legacy-escaped-key-555')
  q.write(() => {
    q.db
      .prepare(
        "INSERT INTO connection(profile,id,name,provider,baseUrl,credential,keyBinding,legacyModel,state) VALUES(?,?,?,?,?,?,'v2',NULL,'active')",
      )
      .run(
        createHash('sha256').update(root).digest('hex'),
        idEscaped,
        'Legacy Escaped',
        'openai-compatible',
        rawEscUrl,
        'remembered',
      )
    q.db
      .prepare(
        "INSERT INTO connection(profile,id,name,provider,baseUrl,credential,keyBinding,legacyModel,state) VALUES(?,?,?,?,?,?,'none',NULL,'active')",
      )
      .run(
        createHash('sha256').update(root).digest('hex'),
        idEscSuffix,
        'Legacy Escaped Suffix',
        'openai-compatible',
        'https://example.test/gateway/%63hat/completions',
        'none',
      )
  })
  // P4R4-10: listConnections & providerConfigLoad succeed cleanly on /gateway/%63hat/completions -> /gateway!
  const listedEsc = conns2.listConnections()
  const suffixRec = listedEsc.find((c) => c.id === idEscSuffix)
  assert.equal(suffixRec?.baseUrl, 'https://example.test/gateway', 'P4R4-10: escaped API suffix must load cleanly as stripped canonical URL')
  // P4R4-6: Rename-only Apply on idEscaped BEFORE load() MUST preserve raw binding so subsequent load() succeeds & journal-rekeys!
  const loadEsc = (await ws2.call('providerConfigLoad', {})) as {
    config: { connections: Array<{ id: string; name: string; provider: ProviderKind; baseUrl: string | null; hasKey: boolean }> }
    configRevision: number
  }
  await ws2.call('providerConfigApply', {
    expectedConfigRevision: loadEsc.configRevision,
    config: {
      connections: loadEsc.config.connections.map((c) =>
        c.id === idEscaped ? { ...c, name: 'Legacy Escaped Renamed' } : c,
      ),
      routes: { interaction: { connectionId: idA, modelId: 'gpt-4o-mini' }, schemaSuggestion: null },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    keys: [],
    removedKeys: [],
  })
  assert.equal(store.has(rawEscAcct), true, 'P4R4-6: rename-only Apply must not discard raw keychain binding before re-key')
  const loadedAfterRename = await conns2.loadConnectionSecret(idEscaped)
  assert.equal(loadedAfterRename.apiKey, 'sk-legacy-escaped-key-555', 'P4R4-6: load after rename-only Apply must succeed')
  assert.equal(store.has(rawEscAcct), false, 'P4R4-6: lazy journaled re-key must clean up old raw keychain entry')
  const storedCanonicalRow = q.db.prepare('SELECT baseUrl FROM connection WHERE id=?').get(idEscaped) as { baseUrl: string }
  assert.equal(storedCanonicalRow.baseUrl, 'https://example.test/gate-way/v1', 'P4R4-6: lazy re-key updates stored baseUrl to canonical')

  // --- P4R4-11: Setup `assign` validates saved Catalog budgets against final planned routes ---
  const loadCat = (await ws2.call('providerConfigLoad', {})) as { config: any; configRevision: number }
  await ws2.call('providerConfigApply', {
    expectedConfigRevision: loadCat.configRevision,
    config: {
      ...loadCat.config,
      extractionSettings: { catalog: { unified: { output_tokens: 12_000 } } },
    },
    extractionRoutes: {
      fields: { connectionId: idA, modelId: 'gpt-4.1' }, // maxTokens = 32768 -> valid for 12000
      reasoning: { connectionId: idB, modelId: 'claude-sonnet-4-5' }, // maxTokens = 64000 -> separate reasoning!
    },
    keys: [],
    removedKeys: [],
  })
  const demoSmall = await conns2.add({
    provider: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'demo-32k', // resolves maxTokens=8192 < 12000!
  })
  await assert.rejects(
    () => ws2.call('assign', { extract: demoSmall.id }),
    (err: Error) => err.message === 'selection_invalid',
    'P4R4-11: Setup assign MUST reject assigning a model whose maxTokens violates saved Catalog output_tokens budget',
  )
  assert.equal(conns2.listRoutes().fields?.connectionId, idA, 'P4R4-11: failed assign must leave live fields route untouched')

  // --- P4R4-12: Concurrent Apply + Setup assign preserves separate Reasoning inside serialized writer transaction ---
  const loadSep = (await ws2.call('providerConfigLoad', {})) as { config: any; configRevision: number }
  // Reset Catalog output_tokens so demoSmall is valid, and delay Apply setting Fields=idA, Reasoning=idB!
  let releaseSep!: () => void
  const sepStarted = new Promise<void>((r) => {
    delayNextSetPassword = () => {
      r()
      return new Promise<void>((done) => { releaseSep = done })
    }
  })
  const sepApply = ws2.call('providerConfigApply', {
    expectedConfigRevision: loadSep.configRevision,
    config: {
      ...loadSep.config,
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: idA, modelId: 'gpt-4o-mini' },
      reasoning: { connectionId: idB, modelId: 'claude-sonnet-4-5' },
    },
    keys: [{ connectionId: idA, key: 'sk-conn-a-sep-6666', remember: true }],
    removedKeys: [],
  })
  await sepStarted
  // Queue Setup assign({ extract: demoSmall.id }) concurrently while Apply is still writing keychain!
  const setupAssign = ws2.call('assign', { extract: demoSmall.id })
  releaseSep()
  await sepApply
  await setupAssign
  const routesAfterSetup = conns2.listRoutes()
  assert.equal(routesAfterSetup.fields?.connectionId, demoSmall.id, 'P4R4-12: Setup assign updates fields route')
  assert.equal(
    routesAfterSetup.reasoning?.connectionId,
    idB,
    'P4R4-12: Setup assign MUST preserve live separate Reasoning route unless replaceSeparateReasoning:true',
  )
  // Explicit replaceSeparateReasoning: true replaces both!
  await ws2.call('assign', { extract: demoSmall.id, replaceSeparateReasoning: true })
  assert.equal(conns2.listRoutes().reasoning?.connectionId, demoSmall.id)

  // --- P4R4-18: Non-persistent keyring (Linux session-only Secret Service) disables keychainAvailable and rejects remember:true ---
  persistenceStatus = 'missing'
  const loadNonPersist = (await ws2.call('providerConfigLoad', {})) as { keychainAvailable: boolean; config: any; configRevision: number }
  assert.equal(loadNonPersist.keychainAvailable, false, 'P4R4-18: non-persistent keyring must report keychainAvailable: false')
  await assert.rejects(
    () =>
      ws2.call('providerConfigApply', {
        expectedConfigRevision: loadNonPersist.configRevision,
        config: loadNonPersist.config,
        keys: [{ connectionId: idA, key: 'sk-non-persist-blocked', remember: true }],
        removedKeys: [],
      }),
    (err: Error) => err.message === 'keyring_unavailable',
    'P4R4-18: providerConfigApply with remember:true MUST reject with keyring_unavailable when persistent keychain is unavailable',
  )
  persistenceStatus = 'available'

  // --- P4R4-14: Reasoning-only Change Inputs preserves absent historical Article `batches_version` pin ---
  const projArt = lib.create('P4R4-14 Article')
  const srcArt = await lib.importPDF(projArt.id, file)
  const artRev = (await ws2.call('initializeSchemaRevision', {
    projectId: projArt.id,
    name: 'Article Template',
    definition: {
      recordScope: 'document' as const,
      recordDescription: 'Article',
      schemaNodes: [{ id: 'f-title', name: 'title', type: 'string', description: 'Title' }],
    },
  })) as { id: string }
  q.write(() => {
    q.db.prepare('UPDATE schema_revision SET approved=1 WHERE id=?').run(artRev.id)
  })
  const fieldsTgt = conns2.effectiveRouteTarget('fields')!
  const reasonAlt = await conns2.add({ provider: 'openai', model: 'gpt-4.1', apiKey: 'sk-art-reason-777' })
  // Seed a historical Article job WITHOUT `batches_version` pin!
  const histArtFields = {
    grounding_overflow: 'windows' as const,
    reading: 'source_spans' as const,
    document_overflow: 'batches' as const,
  }
  const histArtOpts = {
    strategy: 'article',
    article: histArtFields,
  }
  const histJob = q.admit('p4r4-14-hist-art', {
    projectId: projArt.id,
    sourceRevisionId: srcArt.id,
    documentId: srcArt.documentId,
    schemaRevisionId: artRev.id,
    selectionId: randomUUID(),
    strategy: 'ARTICLE',
    mode: 'single',
    generation: srcArt.generation,
    sourceName: 'art.pdf',
    incompletePages: [],
    model: fieldsTgt.model,
    target: fieldsTgt,
    replayKeyVersion: 3,
    options: histArtOpts,
    schema: {
      recordScope: 'document',
      recordDescription: 'Article',
      schemaNodes: [{ id: 'f-title', name: 'title', type: 'string', description: 'Title' }],
    },
  })
  q.command(histJob.id, 'PAUSE')
  const stagedHist = engine.saveSelection(histJob.id, {
    expectedVersion: q.get(histJob.id).controlVersion,
    schemaRevisionId: artRev.id,
    reasoningTarget: reasonAlt,
    methodSettings: { article: histArtFields },
  })
  const stagedSelRow = q.selection(histJob.id, stagedHist.selectionId)!
  const stagedArticleOpts = (stagedSelRow.inputs.options as { article: Record<string, unknown> }).article
  assert.equal(
    'batches_version' in stagedArticleOpts,
    false,
    'P4R4-14: Reasoning-only edit of historical Article selection MUST preserve absent batches_version pin (no batches_version:2 injection)',
  )
  assert.deepEqual(
    stagedSelRow.inputs.options,
    histArtOpts,
    'P4R5-11: Reasoning-only edit of sparse historical Article selection MUST preserve the COMPLETE original options object verbatim (no materialized context/context_tokens/overlap_passages/grounding/batches_version defaults)',
  )
  q.command(histJob.id, 'STOP')
  // Brand-new Article admission STILL applies current default `batches_version: 2`!
  const newAdmitIds = (await ws2.call('admit', {
    request: randomUUID(),
    projectId: projArt.id,
    sourceIds: [srcArt.id],
    schemaId: artRev.id,
    mode: 'single',
    target: fieldsTgt,
    methodSettings: { article: histArtFields },
  })) as string[]
  const newJobOpts = (q.get(newAdmitIds[0]!).inputs.options as { article: Record<string, unknown> }).article
  assert.equal(newJobOpts.batches_version, 2, 'P4R4-14: new Article admission must still default to batches_version: 2')
})

test('P4R5-1, P4R5-15, P4R5-16: initial-dispatch beforeRetry on all HTTP transports, sequential dual-role preflight, Claude probe verifySync, strict multi-sentence refusal classifiers, credential-isolated capability cache, and Google/Anthropic refusal envelopes', async (t) => {
  resetTransportCapabilityCaches()

  // --- P4R5-1 (a): Initial HTTP dispatch runs beforeRetry across ALL 4 HTTP transports and aborts with 0 network calls when revoked ---
  let httpHitCount = 0
  const localHttpUrl = await startHttpServer(t, (_req, res) => {
    httpHitCount += 1
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
  const origFetch = globalThis.fetch
  let stubbedFetchHits = 0
  globalThis.fetch = (async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.startsWith('https://api.anthropic.com/') || url.startsWith('https://generativelanguage.googleapis.com/')) {
      stubbedFetchHits += 1
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return origFetch(input, init)
  }) as typeof fetch
  t.after(() => {
    globalThis.fetch = origFetch
  })

  const preRevoke = async () => {
    throw Error('connection_changed')
  }
  for (const cfg of [
    { providerId: 'openai-compatible' as const, id: 'm1', baseUrl: `${localHttpUrl}/v1`, contextTokens: 32_768, maxTokens: 4096 },
    { providerId: 'ollama' as const, id: 'm1', baseUrl: localHttpUrl, contextTokens: 32_768, maxTokens: 4096 },
    { providerId: 'anthropic' as const, id: 'claude-sonnet-4-5', baseUrl: 'https://api.anthropic.com/v1', contextTokens: 200_000, maxTokens: 4096, apiKey: 'sk-ant-p4r5-revoke' },
    { providerId: 'google' as const, id: 'gemini-2.5-flash', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', contextTokens: 128_000, maxTokens: 4096, apiKey: 'AIzaSy-p4r5-revoke' },
  ]) {
    await assert.rejects(
      () => complete(cfg, SIMPLE_REQ, undefined, undefined, preRevoke),
      (err: Error) => err.message === 'connection_changed',
      `P4R5-1: ${cfg.providerId} initial dispatch must abort via beforeRetry before sending HTTP request`,
    )
  }
  assert.equal(httpHitCount, 0, 'P4R5-1: openai-compatible and ollama must send 0 HTTP requests when revoked before initial dispatch')
  assert.equal(stubbedFetchHits, 0, 'P4R5-1: anthropic and google must send 0 HTTP requests when revoked before initial dispatch')

  // --- P4R5-1 (b): Sequential dual-role preflight (Fields A + Reasoning B) never dispatches B's probe when B is forgotten/replaced while A's probe is pending ---
  let releaseAProbe!: () => void
  let aProbeEntered!: () => void
  const aProbeWaiting = new Promise<void>((r) => { aProbeEntered = r })
  const aProbeHold = new Promise<void>((r) => { releaseAProbe = r })
  let bProbeHits = 0
  const dualPreflightUrl = await startHttpServer(t, async (req, res, bodyText) => {
    const parsed = JSON.parse(bodyText) as { model?: string; response_format?: { json_schema?: { schema?: { properties?: { check?: { enum?: string[] } } } } } }
    if (parsed.model === 'model-a') {
      aProbeEntered()
      await aProbeHold
      const checkVal = parsed.response_format?.json_schema?.schema?.properties?.check?.enum?.[0] ?? ''
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        model: 'model-a',
        choices: [{ message: { role: 'assistant', content: JSON.stringify({ title: 'Atlante', check: checkVal }) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 20, completion_tokens: 10 },
      }))
      return
    }
    bProbeHits += 1
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
  const { q: qPre } = fixture(t)
  const connsPre = new Connections(qPre, 'p4r5-preflight-profile', async () => ({
    async getPassword() { return null },
    async setPassword() {},
    async deleteCredential() { return true },
  }))
  const targetA = await connsPre.add({ provider: 'openai-compatible', baseUrl: `${dualPreflightUrl}/v1`, model: 'model-a', apiKey: 'sk-preflight-a', remember: false })
  const targetB = await connsPre.add({ provider: 'openai-compatible', baseUrl: `${dualPreflightUrl}/v1`, model: 'model-b', apiKey: 'sk-preflight-b', remember: false })
  const admissionPin = { invalidated: false }
  const runDualPreflight = async () => {
    const cfgA = await connsPre.load(targetA, { allowHistoricalTarget: true })
    await probe(cfgA, undefined, complete, async () => {
      if (admissionPin.invalidated) throw Error('connection_changed')
      const fresh = await connsPre.load(targetA, { allowHistoricalTarget: true })
      if (fresh.apiKey !== cfgA.apiKey) throw Error('connection_changed')
    })
    // Mirrors server.ts P4R5-1 fix: Reasoning B is loaded & checked ONLY AFTER A's probe finishes!
    if (admissionPin.invalidated) throw Error('connection_changed')
    const cfgB = await connsPre.load(targetB, { allowHistoricalTarget: true })
    await probe(cfgB, undefined, complete, async () => {
      if (admissionPin.invalidated) throw Error('connection_changed')
      const fresh = await connsPre.load(targetB, { allowHistoricalTarget: true })
      if (fresh.apiKey !== cfgB.apiKey) throw Error('connection_changed')
    })
  }
  const preflightPromise = runDualPreflight()
  await aProbeWaiting
  // Forget B while A's probe is still in flight!
  await connsPre.forget(targetB.id)
  releaseAProbe()
  await assert.rejects(
    () => preflightPromise,
    (err: Error) => err.message === 'connection_changed',
    'P4R5-1: forgetting Reasoning B during Fields A probe must abort before dispatching B probe',
  )
  assert.equal(bProbeHits, 0, 'P4R5-1: Reasoning B probe must NEVER hit the network after B is forgotten during A probe')

  // --- P4R5-1 (c): Claude extraction probe with verifySync aborts before `claude -p` when invalidated during `claude auth status` ---
  const gateDir = mkdtempSync(join(tmpdir(), 'free-p4r5-claude-gate-'))
  t.after(() => rmSync(gateDir, { recursive: true, force: true }))
  const releaseFile = join(gateDir, 'release.txt')
  const authStartedFile = join(gateDir, 'auth-started.txt')
  const promptCalledFile = join(gateDir, 'prompt-called.txt')
  const fakeClaude = makeFakeClaudeCli(
    t,
    `
import fs from 'node:fs'
const args = process.argv.slice(2)
if (args[0] === 'auth' && args[1] === 'status') {
  fs.writeFileSync(${JSON.stringify(authStartedFile)}, '1')
  const deadline = performance.now() + 5000
  while (!fs.existsSync(${JSON.stringify(releaseFile)}) && performance.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15)
  }
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'oauth', accountUuid: 'acct-p4r5-1' }))
  process.exit(0)
}
fs.writeFileSync(${JSON.stringify(promptCalledFile)}, 'CALLED')
process.stdout.write(JSON.stringify({ is_error: false, subtype: 'success', num_turns: 1, structured_output: { title: 'Atlante', check: 'x' }, usage: { input_tokens: 10, output_tokens: 5 } }))
`,
  )
  let claudePinRevoked = false
  const claudeProbeCfg: ModelConfig = {
    providerId: 'claude-code',
    id: 'sonnet',
    baseUrl: 'claude://local',
    contextTokens: 200_000,
    maxTokens: 8192,
    claudeAccountPin: {
      verifySync: () => {
        if (claudePinRevoked) throw Error('connection_changed')
      },
    },
  }
  const claudeProbePromise = probe(
    claudeProbeCfg,
    undefined,
    (cfg, req, sig, _exec, beforeRetry) => complete(cfg, req, sig, undefined, beforeRetry, fakeClaude),
  )
  const waitDeadline = performance.now() + 4000
  while (!existsSync(authStartedFile) && performance.now() < waitDeadline) {
    await new Promise((r) => setTimeout(r, 15))
  }
  assert.equal(existsSync(authStartedFile), true, 'fake claude auth status should have started')
  claudePinRevoked = true
  writeFileSync(releaseFile, 'go')
  await assert.rejects(
    () => claudeProbePromise,
    (err: Error) => err.message === 'connection_changed',
    'P4R5-1: Claude extraction probe verifySync must abort immediately after auth status when revoked',
  )
  assert.equal(existsSync(promptCalledFile), false, 'P4R5-1: claude -p MUST NOT be spawned when probe is revoked during auth status')

  // --- P4R5-15 (a): Complete-diagnostic classifiers reject multi-sentence schema validation errors (0 retries, 0 cache poisoning) ---
  assert.equal(
    classifyHttp4xxError(JSON.stringify({ error: { message: 'Invalid parameter response_format. Name cannot be empty.' } }), 400),
    null,
    'P4R5-15: Invalid parameter response_format. Name cannot be empty. MUST NOT classify as structured-output refusal',
  )
  assert.equal(
    isExplicitOllamaStructuredUnsupported(JSON.stringify({ error: 'Unsupported JSON schema. Array length exceeds maximum 100.' }), 400),
    false,
    'P4R5-15: Ollama Unsupported JSON schema. Array length exceeds maximum 100. MUST NOT trigger prompt-only fallback',
  )

  let openAiValidationHits = 0
  const openAiValidationUrl = await startHttpServer(t, (_req, res) => {
    openAiValidationHits += 1
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'Invalid parameter response_format. Name cannot be empty.' } }))
  })
  await assert.rejects(
    () =>
      probe({
        providerId: 'openai-compatible',
        id: 'val-model',
        baseUrl: `${openAiValidationUrl}/v1`,
        contextTokens: 32_768,
        maxTokens: 4096,
      }),
    /incompatible_schema|provider_unavailable/,
  )
  assert.equal(openAiValidationHits, 1, 'P4R5-15: OpenAI-compat validation error must NOT retry in prompt-only mode')

  let ollamaValidationHits = 0
  const ollamaValidationUrl = await startHttpServer(t, (_req, res) => {
    ollamaValidationHits += 1
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'Unsupported JSON schema. Array length exceeds maximum 100.' }))
  })
  await assert.rejects(
    () =>
      probe({
        providerId: 'ollama',
        id: 'val-ollama',
        baseUrl: ollamaValidationUrl,
        contextTokens: 32_768,
        maxTokens: 4096,
      }),
    /incompatible_schema|provider_unavailable/,
  )
  assert.equal(ollamaValidationHits, 1, 'P4R5-15: Ollama validation error must NOT retry in prompt-only mode')

  // --- P4R5-15 (b): Capability cache is isolated by credential identity (Credential A refusal NEVER makes Credential B skip native response_format) ---
  resetTransportCapabilityCaches()
  const gatewayLog: Array<{ auth: string; hasResponseFormat: boolean; system: string }> = []
  const credIsolationUrl = await startHttpServer(t, (req, res, bodyText) => {
    const auth = String(req.headers.authorization ?? '')
    const parsed = JSON.parse(bodyText) as {
      response_format?: { json_schema?: { schema?: { properties?: { check?: { enum?: string[] } } } } }
      messages?: Array<{ role: string; content: string }>
    }
    const sys = parsed.messages?.find((m) => m.role === 'system')?.content ?? ''
    gatewayLog.push({ auth, hasResponseFormat: Boolean(parsed.response_format), system: sys })
    if (auth === 'Bearer sk-cred-A-p4r5') {
      if (parsed.response_format) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'response_format is not supported for this model' } }))
        return
      }
      const m = sys.match(/"enum":\["([0-9a-f]+)"\]/)
      const checkVal = m?.[1] ?? ''
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        model: 'shared-model',
        choices: [{ message: { role: 'assistant', content: JSON.stringify({ title: 'Atlante', check: checkVal }) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 30, completion_tokens: 15 },
      }))
      return
    }
    // Credential B natively supports response_format!
    const checkVal = parsed.response_format?.json_schema?.schema?.properties?.check?.enum?.[0] ?? ''
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      model: 'shared-model',
      choices: [{ message: { role: 'assistant', content: JSON.stringify({ title: 'Atlante', check: checkVal }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 30, completion_tokens: 15 },
    }))
  })
  // Probe Credential A -> refuses response_format -> falls back to prompt-only (cached for A only!)
  await probe({
    providerId: 'openai-compatible',
    id: 'shared-model',
    baseUrl: `${credIsolationUrl}/v1`,
    apiKey: 'sk-cred-A-p4r5',
    contextTokens: 32_768,
    maxTokens: 4096,
  })
  assert.equal(gatewayLog.length, 2)
  assert.equal(gatewayLog[0]!.hasResponseFormat, true)
  assert.equal(gatewayLog[1]!.hasResponseFormat, false)

  // Probe Credential B on the EXACT SAME gateway + model -> 1st request MUST be native response_format (challenge hidden)!
  await probe({
    providerId: 'openai-compatible',
    id: 'shared-model',
    baseUrl: `${credIsolationUrl}/v1`,
    apiKey: 'sk-cred-B-p4r5',
    contextTokens: 32_768,
    maxTokens: 4096,
  })
  const bCalls = gatewayLog.filter((g) => g.auth === 'Bearer sk-cred-B-p4r5')
  assert.equal(bCalls.length, 1, 'P4R5-15: Credential B must succeed on its 1st native structured-output probe')
  assert.equal(
    bCalls[0]!.hasResponseFormat,
    true,
    'P4R5-15: Credential A prompt-only cache entry MUST NOT bleed onto Credential B on the same gateway+model',
  )
  assert.equal(
    bCalls[0]!.system.includes('"enum"'),
    false,
    'P4R5-15: Credential B must keep hidden probe challenge out of prompt text on its initial request',
  )

  // --- P4R5-16: Exact Google and Anthropic refusal messages inside JSON error envelopes ---
  assert.equal(
    isExplicitGoogleStructuredUnsupported(JSON.stringify({ error: { message: 'Unsupported responseJsonSchema.' } }), 400),
    true,
    'P4R5-16: Google trailing period after responseJsonSchema must NOT be misclassified as a nested property path',
  )
  assert.equal(
    isExplicitGoogleStructuredUnsupported(JSON.stringify({ error: { message: 'Unsupported responseJsonSchema.properties.title' } }), 400),
    false,
    'P4R5-16: genuine nested Google schema path must still be rejected',
  )
  assert.equal(
    isExplicitAnthropicToolUnsupported(JSON.stringify({ error: { type: 'invalid_request_error', message: 'tools parameter is not supported' } }), 400),
    true,
    'P4R5-16: Anthropic "tools parameter is not supported" must be accepted by fallback classifier',
  )
  assert.equal(
    isExplicitAnthropicToolUnsupported(JSON.stringify({ error: { type: 'invalid_request_error', message: 'Unknown field tools' } }), 400),
    true,
    'P4R5-16: Anthropic "Unknown field tools" must be accepted by fallback classifier',
  )
  assert.equal(
    isExplicitAnthropicToolUnsupported(JSON.stringify({ error: { type: 'invalid_request_error', message: 'model parameter is not supported' } }), 400),
    false,
    'P4R5-16: Anthropic non-mechanism parameter error must still be rejected',
  )
})

test('P4R5-2, P4R5-3, P4R5-4, P4R5-6, P4R5-7, P4R5-8, P4R5-9: session capture across delayed Claude auth, cleanRestartAfterVersion snapshot guard, mandatory expectedConfigRevision, OCR revision bump, Setup onlyIfUnset + Use for all, and historical %3b URL compatibility', async (t) => {
  const httpServerUrl = await startHttpServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'gpt-4o-mini' }] }))
  })
  const gateDir = mkdtempSync(join(tmpdir(), 'free-p4r5-ws-gate-'))
  t.after(() => rmSync(gateDir, { recursive: true, force: true }))
  let gateCounter = 0
  const waitMarker = join(gateDir, 'wait.txt')
  const startedMarker = join(gateDir, 'started.txt')
  const fakeClaude = makeFakeClaudeCli(
    t,
    `
import fs from 'node:fs'
const args = process.argv.slice(2)
if (args[0] === 'auth' && args[1] === 'status') {
  if (fs.existsSync(${JSON.stringify(waitMarker)})) {
    fs.writeFileSync(${JSON.stringify(startedMarker)}, String(Date.now()))
    const deadline = performance.now() + 5000
    while (fs.existsSync(${JSON.stringify(waitMarker)}) && performance.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15)
    }
  }
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'oauth', accountUuid: 'acct-p4r5-2' }))
  process.exit(0)
}
process.stdout.write(JSON.stringify({ is_error: false, subtype: 'success', num_turns: 1, result: '{}', usage: { input_tokens: 10, output_tokens: 5 } }))
`,
  )

  const { q, lib, file } = fixture(t)
  const store = new Map<string, string>()
  let delayNextSetPassword: (() => Promise<void>) | null = null
  const conns = new Connections(q, 'p4r5-ws-profile', async (_svc, account) => ({
    async getPassword() { return store.get(account) ?? null },
    async setPassword(v: string) {
      if (delayNextSetPassword) {
        const fn = delayNextSetPassword
        delayNextSetPassword = null
        await fn()
      }
      store.set(account, v)
    },
    async deleteCredential() { return store.delete(account) },
  }))
  const admittedPins: Array<{ jobId: string; apiKey?: string }> = []
  const engine = new Engine(
    q,
    lib,
    async (job, _doc, _sig, pin) => {
      admittedPins.push({ jobId: job.id, apiKey: pin?.initialConfig?.apiKey })
      return { finished: Promise.resolve() }
    },
    () => conns.getCodexAuthEpoch(),
    (tgt) => conns.snapshotConfig(tgt, { allowHistoricalTarget: true }),
    () => conns.getClaudeAuthEpoch(),
  )
  const ws = new Workspace(
    q,
    lib,
    conns,
    engine,
    new Reviews(q),
    async () => {},
    () => {},
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    fakeClaude,
  )

  const proj = lib.create('P4R5 Project')
  const src = await lib.importPDF(proj.id, file)
  const catRev = (await ws.call('initializeSchemaRevision', {
    projectId: proj.id,
    name: 'Catalog Schema',
    definition: {
      recordScope: 'records' as const,
      recordDescription: 'Entries',
      schemaNodes: [{ id: 'f-title', name: 'title', type: 'string', description: 'Title' }],
    },
  })) as { id: string }
  q.write(() => {
    q.db.prepare('UPDATE schema_revision SET approved=1 WHERE id=?').run(catRev.id)
  })

  // --- P4R5-2: Mixed-provider extraction (session Fields A + delayed Claude Code Reasoning) rejects mid-flight session key replacement A -> B across admit, openBatchExtraction, resume, AND durableCommand ---
  const idSess = randomUUID()
  const idClaude = randomUUID()
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: {
      connections: [
        { id: idSess, name: 'Session Gateway', provider: 'openai-compatible', baseUrl: `${httpServerUrl}/v1`, hasKey: true },
        { id: idClaude, name: 'Claude Code', provider: 'claude-code', baseUrl: null, hasKey: false },
      ],
      routes: {
        interaction: { connectionId: idSess, modelId: 'gpt-4o-mini' },
        schemaSuggestion: null,
      },
      extractionModels: {},
      ingestionModels: {},
      extractionSettings: {},
    },
    extractionRoutes: {
      fields: { connectionId: idSess, modelId: 'gpt-4o-mini' },
      reasoning: { connectionId: idClaude, modelId: 'sonnet' },
    },
    keys: [{ connectionId: idSess, key: 'sk-p4r5-session-key-A', remember: false }],
    removedKeys: [],
  })
  const sessFieldsTarget = conns.effectiveRouteTarget('fields')!
  const claudeReasonTarget = conns.effectiveRouteTarget('reasoning')!
  assert.equal(sessFieldsTarget.credential, 'session')

  const baseSessConfig = {
    connections: [
      { id: idSess, name: 'Session Gateway', provider: 'openai-compatible' as const, baseUrl: `${httpServerUrl}/v1`, hasKey: true },
      { id: idClaude, name: 'Claude Code', provider: 'claude-code' as const, baseUrl: null, hasKey: false },
    ],
    routes: {
      interaction: { connectionId: idSess, modelId: 'gpt-4o-mini' },
      schemaSuggestion: null,
    },
    extractionModels: {},
    ingestionModels: {},
    extractionSettings: {},
  }
  const replaceSessionKeyTo = async (nextKey: string) => {
    await ws.call('providerConfigApply', {
      expectedConfigRevision: conns.getConfigRevision(),
      config: baseSessConfig,
      extractionRoutes: {
        fields: { connectionId: idSess, modelId: 'gpt-4o-mini' },
        reasoning: { connectionId: idClaude, modelId: 'sonnet' },
      },
      keys: [{ connectionId: idSess, key: nextKey, remember: false }],
      removedKeys: [],
    })
  }
  const waitForDelayedClaudeAndSwapKey = async <T,>(startOp: () => Promise<T>, nextKey: string) => {
    rmSync(startedMarker, { force: true })
    writeFileSync(waitMarker, String(++gateCounter))
    const opPromise = startOp()
    const deadline = performance.now() + 4000
    while (!existsSync(startedMarker) && performance.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(existsSync(startedMarker), true, 'delayed Claude auth check should be in flight')
    await replaceSessionKeyTo(nextKey)
    rmSync(waitMarker, { force: true })
    await assert.rejects(
      () => opPromise,
      (err: Error) => err.message === 'connection_changed',
      'P4R5-2: replacing session key while Claude verification is pending MUST reject with connection_changed',
    )
  }

  // (a) Direct admit
  const jobsBeforeAdmit = q.db.prepare('SELECT count(*) AS n FROM job').get() as { n: number }
  await waitForDelayedClaudeAndSwapKey(
    () =>
      ws.call('admit', {
        request: randomUUID(),
        projectId: proj.id,
        sourceIds: [src.id],
        schemaId: catRev.id,
        mode: 'single',
        target: sessFieldsTarget,
        reasoningTarget: claudeReasonTarget,
      }),
    'sk-p4r5-session-key-B1',
  )
  assert.equal(
    (q.db.prepare('SELECT count(*) AS n FROM job').get() as { n: number }).n,
    jobsBeforeAdmit.n,
    'P4R5-2: rejected admit must NOT create a job under replacement session credential B',
  )

  // (b) Batch openBatchExtraction
  await waitForDelayedClaudeAndSwapKey(
    () =>
      ws.call('openBatchExtraction', {
        projectId: proj.id,
        schemaRevisionId: catRev.id,
        strategy: 'CATALOG',
        sourceDocumentIds: [src.documentId],
        target: sessFieldsTarget,
        reasoningTarget: claudeReasonTarget,
      }),
    'sk-p4r5-session-key-B2',
  )
  assert.equal(
    (q.db.prepare('SELECT count(*) AS n FROM job').get() as { n: number }).n,
    jobsBeforeAdmit.n,
    'P4R5-2: rejected openBatchExtraction must NOT create a job under replacement session credential B',
  )

  // Seed one paused mixed-provider job for resume & durableCommand checks
  const seededPaused = q.admit('p4r5-2-paused-mixed', {
    projectId: proj.id,
    sourceRevisionId: src.id,
    documentId: src.documentId,
    schemaRevisionId: catRev.id,
    selectionId: randomUUID(),
    strategy: 'CATALOG',
    mode: 'single',
    generation: src.generation,
    sourceName: 'doc.pdf',
    incompletePages: [],
    model: sessFieldsTarget.model,
    target: sessFieldsTarget,
    reasoningTarget: claudeReasonTarget,
    replayKeyVersion: 3,
    catalogConcurrency: 1,
    schema: { recordScope: 'records', recordDescription: 'Entries', schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }] },
    options: { strategy: 'catalog', unified: { defaults: 12, entry_version: 13 } },
  })
  q.command(seededPaused.id, 'PAUSE')

  // (c) Individual resume
  await waitForDelayedClaudeAndSwapKey(
    () =>
      ws.call('resume', {
        id: seededPaused.id,
        confirmedUnknown: false,
      }),
    'sk-p4r5-session-key-B3',
  )
  assert.equal(q.get(seededPaused.id).state, 'paused', 'P4R5-2: rejected resume must keep job paused')

  // (d) durableCommand resume
  await waitForDelayedClaudeAndSwapKey(
    () =>
      ws.call('durableCommand', {
        id: seededPaused.id,
        commandId: randomUUID(),
        expectedVersion: q.get(seededPaused.id).controlVersion,
        action: 'resume',
        confirmedUnknown: false,
      }),
    'sk-p4r5-session-key-B4',
  )
  assert.equal(q.get(seededPaused.id).state, 'paused', 'P4R5-2: rejected durableCommand resume must keep job paused')
  q.command(seededPaused.id, 'STOP')

  // --- P4R5-3: Change inputs after cleanRestart before Provider B commits checkpoint MUST NOT adopt Provider A's snapshot ---
  const connProvA = await conns.add({ provider: 'openai-compatible', baseUrl: `${httpServerUrl}/v1`, model: 'prov-a', apiKey: 'sk-prov-a-111', remember: false })
  const connProvB = await conns.add({ provider: 'openai-compatible', baseUrl: `${httpServerUrl}/v1`, model: 'prov-b', apiKey: 'sk-prov-b-222', remember: false })
  const cleanJob = q.admit('p4r5-3-clean-guard', {
    projectId: proj.id,
    sourceRevisionId: src.id,
    documentId: src.documentId,
    schemaRevisionId: catRev.id,
    selectionId: randomUUID(),
    strategy: 'CATALOG',
    mode: 'single',
    generation: src.generation,
    sourceName: 'doc.pdf',
    incompletePages: [],
    model: connProvA.model,
    target: connProvA,
    replayKeyVersion: 3,
    catalogConcurrency: 1,
    schema: { recordScope: 'records', recordDescription: 'Entries', schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }] },
    options: { strategy: 'catalog', unified: { defaults: 12, entry_version: 13 } },
  })
  const claimedClean = q.claim()!
  assert.equal(claimedClean.id, cleanJob.id)
  const valIdFromA = 'val-from-provider-a'
  q.publish(
    claimedClean,
    1,
    {
      answers: { 'k-from-a': { text: '{"title":"From A"}' } },
      snapshot: {
        records: [{ title: 'From A' }],
        recordScopes: { 0: 'record' },
        values: [
          {
            id: valIdFromA,
            recordId: 'rec-a',
            fieldId: 'f-title',
            node: { id: 'f-title', name: 'title', type: 'string' },
            path: ['records', 0, 'title'],
            selectionId: cleanJob.inputs.selectionId,
            schemaRevisionId: catRev.id,
            modelValue: 'From A',
            processing: 'saved',
            grounding: 'ungrounded',
            evidence: [],
            lineage: [],
          },
        ],
        coverage: { recordScope: 'records', sourceGeneration: src.generation, incompletePages: [], processingComplete: true },
      },
    },
    true,
  )
  assert.equal(q.get(cleanJob.id).version, 1)

  // Stage+adopt a selective reprocess against Provider A (transitions complete -> paused, as after restore),
  // then clean restart onto Provider B (sets cleanRestart: true, cleanRestartAfterVersion: 1), which fails
  // before B commits any checkpoint!
  const selPauseClean = randomUUID()
  const stagedPauseClean = q.stageSelection(cleanJob.id, q.get(cleanJob.id).controlVersion, {
    ...q.get(cleanJob.id).inputs,
    selectionId: selPauseClean,
  })
  q.adoptSelection(cleanJob.id, stagedPauseClean.controlVersion, selPauseClean, [valIdFromA])
  const cleanHead = q.get(cleanJob.id)
  engine.resume(cleanJob.id, true, connProvB, undefined, undefined, undefined, undefined, {
    expectedSelectionId: cleanHead.inputs.selectionId,
    expectedControlVersion: cleanHead.controlVersion,
    cleanRestart: true,
  })
  await engine.idle()
  assert.equal(q.get(cleanJob.id).version, 1, 'Provider B has not committed any checkpoint yet')
  assert.equal(q.get(cleanJob.id).inputs.cleanRestartAfterVersion, 1)

  // Now Change inputs (modify catalogConcurrency) drops cleanRestart while preserving cleanRestartAfterVersion: 1!
  const stagedAfterClean = engine.saveSelection(cleanJob.id, {
    expectedVersion: q.get(cleanJob.id).controlVersion,
    schemaRevisionId: catRev.id,
    catalogConcurrency: 2,
  })
  const stagedCleanRow = q.selection(cleanJob.id, stagedAfterClean.selectionId)!
  assert.equal(stagedCleanRow.inputs.cleanRestart, undefined, 'Change inputs drops transient cleanRestart')
  assert.equal(stagedCleanRow.inputs.cleanRestartAfterVersion, 1, 'P4R5-3: Change inputs MUST preserve cleanRestartAfterVersion')

  // Adopting with a valueId from Provider A MUST reject with selection_invalid!
  assert.throws(
    () => q.adoptSelection(cleanJob.id, stagedAfterClean.controlVersion, stagedAfterClean.selectionId, [valIdFromA]),
    (err: Error) => err.message === 'selection_invalid',
    'P4R5-3: adoptSelection MUST reject reprocessValueIds belonging to a pre-cleanRestart version',
  )
  // Adopting with empty reprocessValueIds MUST succeed with historicalSnapshot = null (NOT 1!)
  const adoptedAfterClean = q.adoptSelection(cleanJob.id, stagedAfterClean.controlVersion, stagedAfterClean.selectionId, [])
  const adoptedCleanRow = q.selection(cleanJob.id, adoptedAfterClean.selectionId)!
  assert.equal(
    adoptedCleanRow.historicalSnapshot,
    null,
    'P4R5-3: adoptSelection MUST store historicalSnapshot=null when latest version <= cleanRestartAfterVersion',
  )

  // Defense-in-depth in worker.ts: even if SQLite historicalSnapshot is forcefully set to 1 while cleanRestartAfterVersion=1,
  // worker MUST NOT pass adoptedSnapshot or pre-restart answers to reader!
  q.write(() => {
    q.db
      .prepare('UPDATE selection SET historicalSnapshot=1 WHERE job=? AND id=?')
      .run(cleanJob.id, adoptedAfterClean.selectionId)
  })
  q.durableCommand(cleanJob.id, {
    id: randomUUID(),
    expectedVersion: adoptedAfterClean.controlVersion,
    action: 'resume',
  })
  const workerClaim = q.claim()!
  let readerReceivedStart: Record<string, unknown> | null = null
  const fakeReader = spawn(
    process.execPath,
    [
      '-e',
      `
const readline = require('node:readline')
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  process.stderr.write('START_JSON:' + JSON.stringify(msg) + '\\n')
  process.stdout.write(JSON.stringify({ done: true, pending: [], snapshot: { records: [], recordScopes: {}, values: [], coverage: { recordScope: 'records', sourceGeneration: ${JSON.stringify(src.generation)}, incompletePages: [], processingComplete: true } } }) + '\\n')
  process.exit(0)
})
`,
    ],
    { windowsHide: true },
  )
  let fakeStderr = ''
  fakeReader.stderr!.on('data', (d) => { fakeStderr += String(d) })
  const workerHandle = startWorker(
    q,
    workerClaim,
    src,
    async () => async () => { throw Error('unexpected llm call') },
    fakeReader,
    () => ({ ok: true as const }),
  )
  await workerHandle.finished
  const startLine = fakeStderr.split(/\r?\n/).find((l) => l.startsWith('START_JSON:'))
  assert.ok(startLine, `fake reader should have logged start payload (stderr=${fakeStderr})`)
  readerReceivedStart = JSON.parse(startLine!.slice('START_JSON:'.length)) as Record<string, unknown>
  assert.equal(readerReceivedStart.adoptedSnapshot, undefined, 'P4R5-3: worker MUST NOT send pre-cleanRestart historicalSnapshot to reader')
  assert.deepEqual(readerReceivedStart.answers, {}, 'P4R5-3: worker MUST NOT send pre-cleanRestart answers to reader')
  assert.equal(readerReceivedStart.priorAnswers, undefined, 'P4R5-3: worker MUST NOT send pre-cleanRestart priorAnswers to reader')

  // --- P4R5-6: Omitting expectedConfigRevision MUST be rejected at BOTH Workspace IPC and Connections API ---
  const idKeepB = randomUUID()
  const loadBeforeB = (await ws.call('providerConfigLoad', {})) as { config: any; configRevision: number }
  await ws.call('providerConfigApply', {
    expectedConfigRevision: loadBeforeB.configRevision,
    config: {
      ...loadBeforeB.config,
      connections: [
        ...loadBeforeB.config.connections,
        { id: idKeepB, name: 'Remembered B', provider: 'openai', baseUrl: 'https://api.openai.com/v1', hasKey: true },
      ],
    },
    keys: [{ connectionId: idKeepB, key: 'sk-keep-b-p4r5-6', remember: true }],
    removedKeys: [],
  })
  // Attempt stale payload WITHOUT expectedConfigRevision -> MUST reject and keep Remembered B + its keychain secret!
  await assert.rejects(
    () =>
      ws.call('providerConfigApply', {
        config: loadBeforeB.config,
        keys: [],
        removedKeys: [],
      }),
    /expectedConfigRevision|invalid|Required/i,
    'P4R5-6: Workspace providerConfigApply MUST reject omitted expectedConfigRevision',
  )
  await assert.rejects(
    () =>
      conns.applyProviderConfig({
        connections: loadBeforeB.config.connections,
        routes: {},
        keys: [],
        removedKeys: [],
      } as any),
    (err: Error) => err.message === 'config_conflict',
    'P4R5-6: Connections.applyProviderConfig MUST reject omitted expectedConfigRevision with config_conflict',
  )
  assert.ok(conns.listConnections().some((c) => c.id === idKeepB), 'P4R5-6: Remembered B must survive rejected unrevisioned Apply')
  assert.equal(store.size, 1, 'P4R5-6: Remembered B keychain credential must remain intact')

  // --- P4R5-7: setPreferences({ ocrModel }) advances configRevision so stale Apply cannot overwrite OCR selection ---
  await ws.call('setPreferences', { ocrModel: 'surya' })
  const loadOcr0 = (await ws.call('providerConfigLoad', {})) as { config: any; configRevision: number; ocrModel: string }
  assert.equal(loadOcr0.ocrModel, 'surya')
  await ws.call('setPreferences', { ocrModel: 'granite_docling_v2_2b' })
  assert.ok(
    conns.getConfigRevision() > loadOcr0.configRevision,
    'P4R5-7: setPreferences({ ocrModel }) MUST advance shared configRevision',
  )
  await assert.rejects(
    () =>
      ws.call('providerConfigApply', {
        expectedConfigRevision: loadOcr0.configRevision,
        config: loadOcr0.config,
        ocrModel: 'surya',
        keys: [],
        removedKeys: [],
      }),
    (err: Error) => err.message === 'config_conflict',
    'P4R5-7: stale Apply after setPreferences({ ocrModel }) MUST reject with config_conflict',
  )
  const loadOcrAfter = (await ws.call('providerConfigLoad', {})) as { ocrModel: string }
  assert.equal(loadOcrAfter.ocrModel, 'granite_docling_v2_2b', 'P4R5-7: newer OCR preference must be preserved')

  // --- P4R5-8 & P4R5-4: Concurrent Apply + Setup assign with onlyIfUnset:['chat','schema'] vs explicit Use-for-all replaceSeparateReasoning:true ---
  const connC = await conns.add({ provider: 'ollama', baseUrl: httpServerUrl, model: 'qwen3:32b' })
  const loadR8 = (await ws.call('providerConfigLoad', {})) as { config: any; configRevision: number }
  let releaseR8!: () => void
  const r8Started = new Promise<void>((r) => {
    delayNextSetPassword = () => {
      r()
      return new Promise<void>((done) => { releaseR8 = done })
    }
  })
  const applyR8 = ws.call('providerConfigApply', {
    expectedConfigRevision: loadR8.configRevision,
    config: {
      ...loadR8.config,
      routes: {
        interaction: { connectionId: idKeepB, modelId: 'gpt-4.1' },
        schemaSuggestion: { connectionId: idKeepB, modelId: 'gpt-4.1' },
      },
    },
    extractionRoutes: {
      fields: { connectionId: idKeepB, modelId: 'gpt-4o-mini' },
      reasoning: { connectionId: idClaude, modelId: 'sonnet' },
    },
    keys: [{ connectionId: idKeepB, key: 'sk-keep-b-r8-rotated', remember: true }],
    removedKeys: [],
  })
  await r8Started
  // Setup queues automatic assignment while Apply is still writing keychain!
  const setupAuto = ws.call('assign', {
    chat: connC.id,
    schema: connC.id,
    extract: connC.id,
    onlyIfUnset: ['chat', 'schema'],
  })
  releaseR8()
  await applyR8
  await setupAuto
  const routesR8 = conns.listRoutes()
  assert.equal(routesR8.interaction?.connectionId, idKeepB, 'P4R5-8: onlyIfUnset MUST preserve concurrently assigned Chat route')
  assert.equal(routesR8.schemaSuggestion?.connectionId, idKeepB, 'P4R5-8: onlyIfUnset MUST preserve concurrently assigned Schema route')
  assert.equal(routesR8.reasoning?.connectionId, idClaude, 'P4R5-8: automatic Setup MUST preserve concurrently assigned separate Reasoning route')
  assert.equal(routesR8.fields?.connectionId, connC.id, 'P4R5-8: Setup updates Fields route')

  // Explicit "Use for all" passes replaceSeparateReasoning: true -> replaces ALL 4 roles including Reasoning!
  await ws.call('assign', {
    chat: connC.id,
    schema: connC.id,
    extract: connC.id,
    replaceSeparateReasoning: true,
  })
  const routesAll = conns.listRoutes()
  assert.equal(routesAll.interaction?.connectionId, connC.id, 'P4R5-4: Use for all updates Chat')
  assert.equal(routesAll.schemaSuggestion?.connectionId, connC.id, 'P4R5-4: Use for all updates Schema')
  assert.equal(routesAll.fields?.connectionId, connC.id, 'P4R5-4: Use for all updates Fields')
  assert.equal(routesAll.reasoning?.connectionId, connC.id, 'P4R5-4: Use for all MUST update Reasoning too (not retain previous remote provider)')

  // --- P4R5-9: Historical escaped URLs (%3b vs %3B) succeed on normal resume, confirmedOriginalTarget resume, and load()+validateConfig() while keeping original selection.inputs bytes and rejecting literal ';' ---
  const idHistEsc = randomUUID()
  const rawLowerEscUrl = 'https://example.test/tenant%3bblue/v1'
  const canonicalUpperEscUrl = 'https://example.test/tenant%3Bblue/v1'
  const histSecret = 'sk-p4r5-9-hist-escaped-key'
  const profileHash = createHash('sha256').update('p4r5-ws-profile').digest('hex')
  const rawAcct = connectionKeyringAccountV2(profileHash, {
    id: idHistEsc,
    provider: 'openai-compatible',
    baseUrl: rawLowerEscUrl,
  })
  store.set(rawAcct, histSecret)
  q.write(() => {
    q.db
      .prepare(
        "INSERT INTO connection(profile,id,name,provider,baseUrl,credential,keyBinding,legacyModel,state) VALUES(?,?,?,?,?,?,?,'','active')",
      )
      .run(profileHash, idHistEsc, 'Hist Escaped', 'openai-compatible', rawLowerEscUrl, 'remembered', 'v2')
    q.db
      .prepare(
        'INSERT OR REPLACE INTO route(profile,role,connectionId,modelId,contextTokens,maxTokens) VALUES(?,?,?,?,?,?)',
      )
      .run(profileHash, 'fields', idHistEsc, 'hist-model', 32_768, 4096)
    q.db
      .prepare(
        'INSERT OR REPLACE INTO route(profile,role,connectionId,modelId,contextTokens,maxTokens) VALUES(?,?,?,?,?,?)',
      )
      .run(profileHash, 'reasoning', idHistEsc, 'hist-model', 32_768, 4096)
  })
  const histTargetLower: Target = {
    id: idHistEsc,
    provider: 'openai-compatible',
    baseUrl: rawLowerEscUrl,
    model: 'hist-model',
    contextTokens: 32_768,
    maxTokens: 4096,
    credential: 'remembered',
  }
  const histEscJob = q.admit('p4r5-9-hist-esc', {
    projectId: proj.id,
    sourceRevisionId: src.id,
    documentId: src.documentId,
    schemaRevisionId: catRev.id,
    selectionId: randomUUID(),
    strategy: 'CATALOG',
    mode: 'single',
    generation: src.generation,
    sourceName: 'doc.pdf',
    incompletePages: [],
    model: 'hist-model',
    target: histTargetLower,
    replayKeyVersion: 3,
    catalogConcurrency: 1,
    schema: { recordScope: 'records', recordDescription: 'Entries', schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }] },
    options: { strategy: 'catalog', unified: { defaults: 12, entry_version: 13 } },
  })
  const origInputsJson = String(
    (q.db.prepare('SELECT inputs FROM selection WHERE job=? AND id=?').get(histEscJob.id, histEscJob.inputs.selectionId) as { inputs: string }).inputs,
  )
  assert.ok(origInputsJson.includes(rawLowerEscUrl))
  q.command(histEscJob.id, 'PAUSE')

  // 1) load() + validateConfig() succeeds on historical %3b target and emits canonical %3B ModelConfig
  const loadedHist = await conns.load(histTargetLower, { allowHistoricalTarget: true })
  assert.equal(loadedHist.apiKey, histSecret)
  assert.equal(loadedHist.baseUrl, canonicalUpperEscUrl)
  assert.doesNotThrow(() => validateConfig(loadedHist), 'P4R5-9: loaded ModelConfig for historical %3b target must pass validateConfig')

  // 2) Normal resume succeeds when active route is the same connection (canonicalized %3B vs job's %3b)!
  await ws.call('resume', { id: histEscJob.id, confirmedUnknown: false })
  await engine.idle()
  const afterNormalInputsJson = String(
    (q.db.prepare('SELECT inputs FROM selection WHERE job=? AND id=?').get(histEscJob.id, histEscJob.inputs.selectionId) as { inputs: string }).inputs,
  )
  assert.equal(afterNormalInputsJson, origInputsJson, 'P4R5-9: normal resume MUST preserve original selection.inputs bytes verbatim')

  // 3) Switch active route away -> confirmedOriginalTarget resume ALSO succeeds!
  await ws.call('assign', { extract: connC.id, replaceSeparateReasoning: true })
  const headForConfirm = q.get(histEscJob.id)
  await ws.call('resume', {
    id: histEscJob.id,
    confirmedUnknown: false,
    confirmedOriginalTarget: true,
    expectedSelectionId: headForConfirm.inputs.selectionId,
    expectedControlVersion: headForConfirm.controlVersion,
  })
  await engine.idle()

  // 4) Literal ';' (distinct path semantics from %3B!) MUST still be rejected with connection_changed!
  await assert.rejects(
    () =>
      conns.load(
        { ...histTargetLower, baseUrl: 'https://example.test/tenant;blue/v1' },
        { allowHistoricalTarget: true },
      ),
    (err: Error) => err.message === 'connection_changed',
    'P4R5-9: literal semicolon path MUST NOT match percent-encoded %3B connection',
  )
})

test('P4R6-1, P4R6-2, P4R6-7: remembered credential generation pinning on extraction, Chat/assistant credential pinning across delayed Claude auth, and paginated model discovery revocation', async (t) => {
  const httpServerUrl = await startHttpServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'gpt-4o-mini' }] }))
  })
  const gateDir = mkdtempSync(join(tmpdir(), 'free-p4r6-gate-'))
  t.after(() => rmSync(gateDir, { recursive: true, force: true }))
  const waitMarker = join(gateDir, 'wait.txt')
  const startedMarker = join(gateDir, 'started.txt')
  let gateSeq = 0
  const fakeClaude = makeFakeClaudeCli(
    t,
    `
import fs from 'node:fs'
const args = process.argv.slice(2)
if (args[0] === 'auth' && args[1] === 'status') {
  if (fs.existsSync(${JSON.stringify(waitMarker)})) {
    fs.writeFileSync(${JSON.stringify(startedMarker)}, String(Date.now()))
    const deadline = performance.now() + 5000
    while (fs.existsSync(${JSON.stringify(waitMarker)}) && performance.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15)
    }
  }
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'oauth', accountUuid: 'acct-p4r6' }))
  process.exit(0)
}
process.stdout.write(JSON.stringify({ is_error: false, subtype: 'success', num_turns: 1, result: '{}', usage: { input_tokens: 10, output_tokens: 5 } }))
`,
  )

  const { q, lib, file } = fixture(t)
  const store = new Map<string, string>()
  let onNextGetPassword: ((account: string) => Promise<void> | void) | null = null
  const conns = new Connections(q, 'p4r6-profile', async (_svc, account) => ({
    async getPassword() {
      if (onNextGetPassword) {
        const hook = onNextGetPassword
        await hook(account)
      }
      return store.get(account) ?? null
    },
    async setPassword(v: string) {
      store.set(account, v)
    },
    async deleteCredential() {
      return store.delete(account)
    },
  }))
  const admittedPins: Array<{ jobId: string; fieldsKey?: string; reasoningKey?: string }> = []
  const engine = new Engine(
    q,
    lib,
    async (job, _doc, _sig, pin) => {
      admittedPins.push({
        jobId: job.id,
        fieldsKey: pin?.initialConfig?.apiKey,
        reasoningKey: pin?.reasoningConfig?.apiKey,
      })
      return { finished: Promise.resolve() }
    },
    () => conns.getCodexAuthEpoch(),
    (tgt) => conns.snapshotConfig(tgt, { allowHistoricalTarget: true }),
    () => conns.getClaudeAuthEpoch(),
  )
  const sentChatKeys: string[] = []
  const recordingSend: typeof complete = async (cfg) => {
    sentChatKeys.push(cfg.apiKey ?? '(none)')
    return { text: JSON.stringify({ intent: 'none', focus: null }), inputTokens: 10, outputTokens: 5 }
  }
  const ws = new Workspace(
    q,
    lib,
    conns,
    engine,
    new Reviews(q),
    async () => {},
    () => {},
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    recordingSend,
    listHttpModels,
    undefined,
    undefined,
    fakeClaude,
  )

  const proj = lib.create('P4R6 Project')
  const src = await lib.importPDF(proj.id, file)
  const catRev = (await ws.call('initializeSchemaRevision', {
    projectId: proj.id,
    name: 'Catalog',
    definition: {
      recordScope: 'records' as const,
      recordDescription: 'Entries',
      schemaNodes: [{ id: 'f-title', name: 'title', type: 'string', description: 'Title' }],
    },
  })) as { id: string }
  q.write(() => {
    q.db.prepare('UPDATE schema_revision SET approved=1 WHERE id=?').run(catRev.id)
  })

  // --- P4R6-1: Separate Fields + Reasoning remembered connections: Apply replacing Reasoning key commits between Fields load and Reasoning load -> MUST reject with connection_changed (never pin fake-new-account)! ---
  const idFields = randomUUID()
  const idReason = randomUUID()
  const cfgDualRem = {
    connections: [
      { id: idFields, name: 'Rem Fields', provider: 'openai-compatible' as const, baseUrl: `${httpServerUrl}/v1`, hasKey: true },
      { id: idReason, name: 'Rem Reasoning', provider: 'openai' as const, baseUrl: 'https://api.openai.com/v1', hasKey: true },
    ],
    routes: {
      interaction: { connectionId: idFields, modelId: 'gpt-4o-mini' },
      schemaSuggestion: null,
    },
    extractionModels: {},
    ingestionModels: {},
    extractionSettings: {},
  }
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: cfgDualRem,
    extractionRoutes: {
      fields: { connectionId: idFields, modelId: 'gpt-4o-mini' },
      reasoning: { connectionId: idReason, modelId: 'gpt-4.1' },
    },
    keys: [
      { connectionId: idFields, key: 'sk-fields-original', remember: true },
      { connectionId: idReason, key: 'sk-reason-fake-original', remember: true },
    ],
    removedKeys: [],
  })
  const fieldsRemTarget = conns.effectiveRouteTarget('fields')!
  const reasonRemTarget = conns.effectiveRouteTarget('reasoning')!

  // Helper that intercepts Fields's keychain getPassword, queues a replacement Apply for Reasoning right behind
  // Fields's load inside Connections.serial, then releases Fields's getPassword so Apply commits BEFORE Reasoning loads!
  const raceRememberedReasoningReplacement = async <T,>(startOp: () => Promise<T>, nextKey: string) => {
    let applyPromise: Promise<unknown> | null = null
    let tripped = false
    onNextGetPassword = async (account) => {
      if (tripped || !account.includes(idFields)) return
      tripped = true
      onNextGetPassword = null
      // Queue replacement Apply for Reasoning while Fields's serialized load is still in progress!
      applyPromise = conns.applyProviderConfig({
        expectedConfigRevision: conns.getConfigRevision(),
        connections: cfgDualRem.connections,
        routes: {
          interaction: { connectionId: idFields, modelId: 'gpt-4o-mini' },
          schemaSuggestion: null,
          fields: { connectionId: idFields, modelId: 'gpt-4o-mini' },
          reasoning: { connectionId: idReason, modelId: 'gpt-4.1' },
        },
        keys: [{ connectionId: idReason, key: nextKey, remember: true }],
        removedKeys: [],
      })
    }
    const opPromise = startOp()
    await assert.rejects(
      () => opPromise,
      (err: Error) => err.message === 'connection_changed',
      'P4R6-1: replacing Reasoning remembered key between Fields load and Reasoning load MUST reject with connection_changed',
    )
    assert.ok(applyPromise, 'interleaved replacement Apply should have been queued')
    await applyPromise
  }

  const jobsBeforeP4R6_1 = (q.db.prepare('SELECT count(*) AS n FROM job').get() as { n: number }).n
  await raceRememberedReasoningReplacement(
    () =>
      ws.call('admit', {
        request: randomUUID(),
        projectId: proj.id,
        sourceIds: [src.id],
        schemaId: catRev.id,
        mode: 'single',
        target: fieldsRemTarget,
        reasoningTarget: reasonRemTarget,
      }),
    'sk-reason-fake-new-1',
  )
  await raceRememberedReasoningReplacement(
    () =>
      ws.call('openBatchExtraction', {
        projectId: proj.id,
        schemaRevisionId: catRev.id,
        strategy: 'CATALOG',
        sourceDocumentIds: [src.documentId],
        target: fieldsRemTarget,
        reasoningTarget: reasonRemTarget,
      }),
    'sk-reason-fake-new-2',
  )
  assert.equal(
    (q.db.prepare('SELECT count(*) AS n FROM job').get() as { n: number }).n,
    jobsBeforeP4R6_1,
    'P4R6-1: rejected admit/openBatchExtraction must NOT admit any job with replacement remembered credential',
  )
  assert.equal(
    admittedPins.some((p) => p.reasoningKey?.includes('fake-new')),
    false,
    'P4R6-1: admission pins must NEVER contain the replacement remembered credential',
  )

  // Seed a paused dual-remembered job to verify resume & durableCommand too!
  const pausedDualRem = q.admit('p4r6-1-paused', {
    projectId: proj.id,
    sourceRevisionId: src.id,
    documentId: src.documentId,
    schemaRevisionId: catRev.id,
    selectionId: randomUUID(),
    strategy: 'CATALOG',
    mode: 'single',
    generation: src.generation,
    sourceName: 'doc.pdf',
    incompletePages: [],
    model: fieldsRemTarget.model,
    target: fieldsRemTarget,
    reasoningTarget: reasonRemTarget,
    replayKeyVersion: 3,
    catalogConcurrency: 1,
    schema: { recordScope: 'records', recordDescription: 'Entries', schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }] },
    options: { strategy: 'catalog', unified: { defaults: 12, entry_version: 13 } },
  })
  q.command(pausedDualRem.id, 'PAUSE')
  await raceRememberedReasoningReplacement(
    () => ws.call('resume', { id: pausedDualRem.id, confirmedUnknown: false }),
    'sk-reason-fake-new-3',
  )
  await raceRememberedReasoningReplacement(
    () =>
      ws.call('durableCommand', {
        id: pausedDualRem.id,
        commandId: randomUUID(),
        expectedVersion: q.get(pausedDualRem.id).controlVersion,
        action: 'resume',
        confirmedUnknown: false,
      }),
    'sk-reason-fake-new-4',
  )
  assert.equal(q.get(pausedDualRem.id).state, 'paused', 'P4R6-1: paused job must remain paused when remembered key changes mid-resume')
  q.command(pausedDualRem.id, 'STOP')

  // --- P4R6-2: Chat (and editSchema / generateSchema) with HTTP session A + delayed Claude Code Reasoning -> replacing A with B during Claude verification MUST reject with connection_changed and dispatch 0 calls under B! ---
  const idChatSess = randomUUID()
  const idClaude = randomUUID()
  const cfgChatClaude = {
    connections: [
      { id: idChatSess, name: 'Chat Session', provider: 'openai-compatible' as const, baseUrl: `${httpServerUrl}/v1`, hasKey: true },
      { id: idClaude, name: 'Claude Code', provider: 'claude-code' as const, baseUrl: null, hasKey: false },
    ],
    routes: {
      interaction: { connectionId: idChatSess, modelId: 'gpt-4o-mini' },
      schemaSuggestion: { connectionId: idChatSess, modelId: 'gpt-4o-mini' },
    },
    extractionModels: {},
    ingestionModels: {},
    extractionSettings: {},
  }
  await ws.call('providerConfigApply', {
    expectedConfigRevision: conns.getConfigRevision(),
    config: cfgChatClaude,
    extractionRoutes: {
      fields: { connectionId: idChatSess, modelId: 'gpt-4o-mini' },
      reasoning: { connectionId: idClaude, modelId: 'sonnet' },
    },
    keys: [{ connectionId: idChatSess, key: 'sk-chat-original-A', remember: false }],
    removedKeys: [],
  })

  const raceChatReplacementDuringClaudeAuth = async <T,>(startOp: () => Promise<T>, nextKey: string) => {
    rmSync(startedMarker, { force: true })
    writeFileSync(waitMarker, String(++gateSeq))
    const opPromise = startOp()
    const deadline = performance.now() + 4000
    // A wall-clock correction must not end the wait before the fake CLI starts.
    const wall = Date.now
    const jump = t.mock.method(Date, 'now', () => wall() + 6_000)
    try {
      while (!existsSync(startedMarker) && performance.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15))
      }
    } finally {
      jump.mock.restore()
    }
    assert.equal(existsSync(startedMarker), true, 'delayed Claude auth check should be in flight')
    await ws.call('providerConfigApply', {
      expectedConfigRevision: conns.getConfigRevision(),
      config: cfgChatClaude,
      extractionRoutes: {
        fields: { connectionId: idChatSess, modelId: 'gpt-4o-mini' },
        reasoning: { connectionId: idClaude, modelId: 'sonnet' },
      },
      keys: [{ connectionId: idChatSess, key: nextKey, remember: false }],
      removedKeys: [],
    })
    rmSync(waitMarker, { force: true })
    await assert.rejects(
      () => opPromise,
      (err: Error) => err.message === 'connection_changed',
      'P4R6-2: replacing Chat session key while Claude verification is pending MUST reject with connection_changed',
    )
  }

  sentChatKeys.length = 0
  await raceChatReplacementDuringClaudeAuth(
    () =>
      ws.call('schemaChat', {
        projectId: proj.id,
        message: 'Summarize what this document is about.',
        activeSourceRevisionId: src.id,
        operationId: randomUUID(),
      }),
    'sk-chat-replacement-B1',
  )
  await raceChatReplacementDuringClaudeAuth(
    () =>
      ws.call('editSchema', {
        projectId: proj.id,
        instruction: 'Add an author field.',
        currentSchema: { recordDescription: 'Entries', schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }] },
        activeSourceRevisionId: src.id,
        operationId: randomUUID(),
      }),
    'sk-chat-replacement-B2',
  )
  assert.deepEqual(
    sentChatKeys,
    [],
    `P4R6-2: ZERO assistant calls may be dispatched through replacement Chat credentials (got ${JSON.stringify(sentChatKeys)})`,
  )

  // --- P4R6-7: Paginated Google & Anthropic model discovery aborts BEFORE page 2 when stored connection is forgotten while page 1 is in flight ---
  const origFetch = globalThis.fetch
  let googlePageCalls = 0
  let anthropicPageCalls = 0
  let holdPage1: (() => Promise<void>) | null = null
  globalThis.fetch = (async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/models')) {
      googlePageCalls += 1
      const isPage2 = url.includes('pageToken=')
      if (!isPage2 && holdPage1) {
        const fn = holdPage1
        holdPage1 = null
        await fn()
      }
      return new Response(
        JSON.stringify(
          isPage2
            ? { models: [{ name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro' }] }
            : { models: [{ name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' }], nextPageToken: 'tok-p2' },
        ),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.startsWith('https://api.anthropic.com/v1/models')) {
      anthropicPageCalls += 1
      const isPage2 = url.includes('after_id=')
      if (!isPage2 && holdPage1) {
        const fn = holdPage1
        holdPage1 = null
        await fn()
      }
      return new Response(
        JSON.stringify(
          isPage2
            ? { data: [{ id: 'claude-haiku-4-5' }], has_more: false }
            : { data: [{ id: 'claude-sonnet-4-5' }], has_more: true, last_id: 'claude-sonnet-4-5' },
        ),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return origFetch(input, init)
  }) as typeof fetch
  t.after(() => {
    globalThis.fetch = origFetch
  })

  // (a) Google listModels + forget mid-page-1 -> 0 page-2 requests!
  const gConn = await conns.add({ provider: 'google', model: 'gemini-2.5-flash', apiKey: 'AIzaSy-p4r6-7-forget-1', remember: false })
  googlePageCalls = 0
  let releaseG1!: () => void
  const g1Entered = new Promise<void>((r) => {
    holdPage1 = () => {
      r()
      return new Promise<void>((done) => { releaseG1 = done })
    }
  })
  const listGooglePromise = ws.call('listModels', { providerId: 'google', connectionId: gConn.id })
  await g1Entered
  await ws.call('forget', { id: gConn.id })
  releaseG1()
  await assert.rejects(
    () => listGooglePromise,
    (err: Error) => err.message === 'connection_changed',
    'P4R6-7: Google listModels must abort with connection_changed when forgotten during page 1',
  )
  assert.equal(googlePageCalls, 1, 'P4R6-7: Google listModels MUST NOT send page 2 after connection is forgotten')

  // (b) Google providerConfigProbe + forget mid-page-1 -> 0 page-2 requests!
  const gConn2 = await conns.add({ provider: 'google', model: 'gemini-2.5-flash', apiKey: 'AIzaSy-p4r6-7-forget-2', remember: false })
  googlePageCalls = 0
  let releaseG2!: () => void
  const g2Entered = new Promise<void>((r) => {
    holdPage1 = () => {
      r()
      return new Promise<void>((done) => { releaseG2 = done })
    }
  })
  const probeGooglePromise = ws.call('providerConfigProbe', {
    connection: { id: gConn2.id, name: 'Google', provider: 'google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', hasKey: true },
    useStoredKey: true,
  })
  await g2Entered
  await ws.call('forget', { id: gConn2.id })
  releaseG2()
  await assert.rejects(
    () => probeGooglePromise,
    (err: Error) => err.message === 'connection_changed',
    'P4R6-7: Google providerConfigProbe must abort with connection_changed when forgotten during page 1',
  )
  assert.equal(googlePageCalls, 1, 'P4R6-7: Google providerConfigProbe MUST NOT send page 2 after connection is forgotten')

  // (c) Anthropic providerConfigProbe + key replacement mid-page-1 -> 0 page-2 requests!
  const aConn = await conns.add({ provider: 'anthropic', model: 'claude-sonnet-4-5', apiKey: 'sk-ant-p4r6-7-old', remember: false })
  anthropicPageCalls = 0
  let releaseA1!: () => void
  const a1Entered = new Promise<void>((r) => {
    holdPage1 = () => {
      r()
      return new Promise<void>((done) => { releaseA1 = done })
    }
  })
  const probeAnthropicPromise = ws.call('providerConfigProbe', {
    connection: { id: aConn.id, name: 'Anthropic', provider: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', hasKey: true },
    useStoredKey: true,
  })
  await a1Entered
  await ws.call('forget', { id: aConn.id })
  releaseA1()
  await assert.rejects(
    () => probeAnthropicPromise,
    (err: Error) => err.message === 'connection_changed',
    'P4R6-7: Anthropic providerConfigProbe must abort with connection_changed when forgotten during page 1',
  )
  assert.equal(anthropicPageCalls, 1, 'P4R6-7: Anthropic providerConfigProbe MUST NOT send page 2 after connection is forgotten')
})

test('P4R6-3, P4R6-6, P4R6-11, P4R6-12: restored job Change-inputs clean-restart floor, legacy %3b/%3B batch replay dedup, strict schema-validation refusal rejection, and dotted model ID refusal acceptance', async (t) => {
  // --- P4R6-3: Backup + restore of paused Catalog extraction with completed records from Provider A -> Change inputs before first resume enforces clean-restart boundary! ---
  const { db, q, lib, root, file } = fixture(t)
  migrate(db)
  const storeA = new Map<string, string>()
  const connsA = new Connections(q, root, async (_svc, acct) => ({
    async getPassword() { return storeA.get(acct) ?? null },
    async setPassword(v: string) { storeA.set(acct, v) },
    async deleteCredential() { return storeA.delete(acct) },
  }))
  const engineA = new Engine(q, lib, async () => ({ finished: Promise.resolve() }))
  const wsA = new Workspace(q, lib, connsA, engineA, new Reviews(q), async () => {}, () => {}, () => {})
  const projA = lib.create('P4R6-3 Restored')
  const srcA = await lib.importPDF(projA.id, file)
  const revA = (await wsA.call('initializeSchemaRevision', {
    projectId: projA.id,
    name: 'Catalog',
    definition: {
      recordScope: 'records' as const,
      recordDescription: 'Entries',
      schemaNodes: [{ id: 'f-title', name: 'title', type: 'string', description: 'Title' }],
    },
  })) as { id: string }
  q.write(() => { q.db.prepare('UPDATE schema_revision SET approved=1 WHERE id=?').run(revA.id) })
  const targetA = await connsA.add({ provider: 'openai', model: 'gpt-4o-mini', apiKey: 'sk-p4r6-3-prov-a', remember: false })

  const jobA = q.admit('p4r6-3-cat-a', {
    projectId: projA.id,
    sourceRevisionId: srcA.id,
    documentId: srcA.documentId,
    schemaRevisionId: revA.id,
    selectionId: randomUUID(),
    strategy: 'CATALOG',
    mode: 'single',
    generation: srcA.generation,
    sourceName: 'doc.pdf',
    incompletePages: [],
    model: targetA.model,
    target: targetA,
    replayKeyVersion: 3,
    catalogConcurrency: 1,
    schema: { recordScope: 'records', recordDescription: 'Entries', schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }] },
    options: { strategy: 'catalog', unified: { defaults: 12, entry_version: 13 } },
  })
  const claimedA = q.claim()!
  const valIdFromA = 'val-a-completed-record'
  q.publish(
    claimedA,
    1,
    {
      answers: { 'k-a': { text: '{"title":"From Provider A"}' } },
      snapshot: {
        records: [{ title: 'From Provider A' }],
        recordScopes: { 0: 'record' },
        values: [
          {
            id: valIdFromA,
            recordId: 'rec-a',
            fieldId: 'f-title',
            node: { id: 'f-title', name: 'title', type: 'string' },
            path: ['records', 0, 'title'],
            selectionId: jobA.inputs.selectionId,
            schemaRevisionId: revA.id,
            modelValue: 'From Provider A',
            processing: 'saved',
            grounding: 'ungrounded',
            evidence: [],
            lineage: [],
          },
        ],
        coverage: { recordScope: 'records', sourceGeneration: srcA.generation, incompletePages: [], processingComplete: false },
      },
    },
    false,
  )
  q.command(jobA.id, 'PAUSE')
  q.finish(claimedA)
  assert.equal(q.get(jobA.id).state, 'paused')
  assert.equal(q.get(jobA.id).version, 1)

  // Verify non-restored job STILL preserves ordinary selective reuse (historicalSnapshot = 1)!
  const file2 = join(mkdtempSync(join(tmpdir(), 'free-p4r6-3-pdf2-')), 'doc2.pdf')
  t.after(() => rmSync(join(file2, '..'), { recursive: true, force: true }))
  writeFileSync(file2, Buffer.from('%PDF-1.6\nsecond document bytes\n%%EOF'))
  const srcA2 = await lib.importPDF(projA.id, file2)
  const targetA2 = await connsA.add({ provider: 'openai', model: 'gpt-4.1', apiKey: 'sk-p4r6-3-prov-a2', remember: false })
  const nonRestoredJob = q.admit('p4r6-3-non-restored', {
    projectId: projA.id,
    sourceRevisionId: srcA2.id,
    documentId: srcA2.documentId,
    schemaRevisionId: revA.id,
    selectionId: randomUUID(),
    strategy: 'CATALOG',
    mode: 'single',
    generation: srcA2.generation,
    sourceName: 'doc2.pdf',
    incompletePages: [],
    model: targetA.model,
    target: targetA,
    replayKeyVersion: 3,
    catalogConcurrency: 1,
    schema: { recordScope: 'records', recordDescription: 'Entries', schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }] },
    options: { strategy: 'catalog', unified: { defaults: 12, entry_version: 13 } },
  })
  const claimedNR = q.claim()!
  const nrPacket = structuredClone(q.latest(jobA.id)!)
  nrPacket.snapshot.coverage.sourceGeneration = srcA2.generation
  nrPacket.snapshot.values[0]!.selectionId = nonRestoredJob.inputs.selectionId
  q.publish(claimedNR, 1, nrPacket, false)
  q.command(nonRestoredJob.id, 'PAUSE')
  q.finish(claimedNR)
  const stagedNR = engineA.saveSelection(nonRestoredJob.id, {
    expectedVersion: q.get(nonRestoredJob.id).controlVersion,
    schemaRevisionId: revA.id,
    target: targetA2,
  })
  const adoptedNR = q.adoptSelection(nonRestoredJob.id, stagedNR.controlVersion, stagedNR.selectionId, [valIdFromA])
  assert.equal(
    q.selection(nonRestoredJob.id, adoptedNR.selectionId)!.historicalSnapshot,
    1,
    'P4R6-3: non-restored paused job MUST preserve ordinary selective reuse (historicalSnapshot = 1)',
  )
  q.command(nonRestoredJob.id, 'STOP')

  // Backup and restore into a brand-new archive directory!
  const backupBase = mkdtempSync(join(tmpdir(), 'free-p4r6-3-bak-'))
  let dbRestored: DatabaseSync | undefined
  t.after(() => {
    try { if (dbRestored?.isOpen) dbRestored.close() } catch { /* ignore */ }
    rmSync(backupBase, { recursive: true, force: true })
  })
  const copyDir = join(backupBase, 'copy')
  const restoredDir = join(backupBase, 'restored')
  backup(db, root, copyDir)
  restore(copyDir, restoredDir)
  q.command(jobA.id, 'STOP')

  dbRestored = new DatabaseSync(join(restoredDir, 'archive.sqlite'))
  migrate(dbRestored)
  const qRestored = new Queue(dbRestored)
  const libRestored = new Library(qRestored, restoredDir, async () => { throw Error('unexpected parse') })
  const connsRestored = new Connections(qRestored, restoredDir, async () => ({
    async getPassword() { return null },
    async setPassword() {},
    async deleteCredential() { return true },
  }))
  const engineRestored = new Engine(qRestored, libRestored, async () => ({ finished: Promise.resolve() }))
  new Workspace(qRestored, libRestored, connsRestored, engineRestored, new Reviews(qRestored), async () => {}, () => {}, () => {})

  assert.equal(qRestored.restoredCleanFloor(jobA.id), 1, 'P4R6-3: restored suspended job must record restoredCleanFloor=1')
  const targetB = await connsRestored.add({ provider: 'openai', model: 'gpt-4.1', apiKey: 'sk-p4r6-3-prov-b', remember: false })

  // Before resuming, use Change inputs to select Provider B and adopt!
  const stagedRestored = engineRestored.saveSelection(jobA.id, {
    expectedVersion: qRestored.get(jobA.id).controlVersion,
    schemaRevisionId: revA.id,
    target: targetB,
  })
  assert.equal(
    qRestored.selection(jobA.id, stagedRestored.selectionId)!.inputs.cleanRestartAfterVersion,
    1,
    'P4R6-3: Change inputs on restored suspended job MUST stamp cleanRestartAfterVersion=1',
  )
  assert.throws(
    () => qRestored.adoptSelection(jobA.id, stagedRestored.controlVersion, stagedRestored.selectionId, [valIdFromA]),
    (err: Error) => err.message === 'selection_invalid',
    'P4R6-3: Change inputs adoption on restored job MUST reject pre-restore reprocessValueIds',
  )
  const adoptedRestored = qRestored.adoptSelection(jobA.id, stagedRestored.controlVersion, stagedRestored.selectionId, [])
  const adoptedRestoredRow = qRestored.selection(jobA.id, adoptedRestored.selectionId)!
  assert.equal(
    adoptedRestoredRow.historicalSnapshot,
    null,
    'P4R6-3: Change inputs adoption on restored job MUST store historicalSnapshot=null (never resurrect Provider A)',
  )
  assert.equal(adoptedRestoredRow.inputs.cleanRestartAfterVersion, 1)
  assert.equal(qRestored.restoredCleanFloor(jobA.id), 0, 'restoredCleanFloor cleared once durably stamped onto adopted selection')

  // --- P4R6-6: Legacy %3b batch (both v6 connection-ID-only digest AND legacy v7 unnormalized-%3b digest) replays cleanly when reopened with canonical %3B (zero duplicate paid extractions!) ---
  assert.equal(sameCompatBaseUrl('openai-compatible', 'https://example.test/tenant%3bblue/v1', 'https://example.test/tenant%3Bblue/v1'), true)
  assert.equal(sameCompatBaseUrl('openai-compatible', 'https://example.test/tenant;blue/v1', 'https://example.test/tenant%3Bblue/v1'), false)

  const idEscBatch = randomUUID()
  const lowerUrl = 'https://example.test/tenant%3bblue/v1'
  const upperUrl = 'https://example.test/tenant%3Bblue/v1'
  const profHash = createHash('sha256').update(root).digest('hex')
  const keyEsc = 'sk-p4r6-6-esc-batch'
  storeA.set(connectionKeyringAccountV2(profHash, { id: idEscBatch, provider: 'openai-compatible', baseUrl: lowerUrl }), keyEsc)
  q.write(() => {
    q.db
      .prepare(
        "INSERT INTO connection(profile,id,name,provider,baseUrl,credential,keyBinding,legacyModel,state) VALUES(?,?,?,?,?,?,?,'','active')",
      )
      .run(profHash, idEscBatch, 'Escaped Batch', 'openai-compatible', lowerUrl, 'remembered', 'v2')
    q.db
      .prepare('INSERT OR REPLACE INTO route(profile,role,connectionId,modelId,contextTokens,maxTokens) VALUES(?,?,?,?,?,?)')
      .run(profHash, 'fields', idEscBatch, 'batch-model', 32_768, 4096)
    q.db
      .prepare('INSERT OR REPLACE INTO route(profile,role,connectionId,modelId,contextTokens,maxTokens) VALUES(?,?,?,?,?,?)')
      .run(profHash, 'reasoning', idEscBatch, 'batch-model', 32_768, 4096)
  })
  const liveCanonBatchTarget = connsA.effectiveRouteTarget('fields')!
  assert.equal(liveCanonBatchTarget.baseUrl, upperUrl)
  const legacyLowerTarget: Target = { ...liveCanonBatchTarget, baseUrl: lowerUrl }
  const batchOpts = {
    strategy: 'catalog',
    unified: { defaults: 12, entry_version: 13 },
  }

  // Case (a): Legacy v6 connection-ID-only digest batch whose member stores `%3b`
  const v6BatchId = randomUUID()
  const v6Job = q.admit('p4r6-6-v6-job', {
    projectId: projA.id,
    sourceRevisionId: srcA.id,
    documentId: srcA.documentId,
    schemaRevisionId: revA.id,
    selectionId: randomUUID(),
    strategy: 'CATALOG',
    mode: 'batch',
    batchId: v6BatchId,
    generation: srcA.generation,
    sourceName: 'doc.pdf',
    incompletePages: [],
    model: legacyLowerTarget.model,
    target: legacyLowerTarget,
    replayKeyVersion: 2,
    catalogConcurrency: 1,
    schema: { recordScope: 'records', recordDescription: 'Entries', schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }] },
    options: batchOpts,
  })
  q.command(v6Job.id, 'STOP')
  const v6Digest = computeBatchSelectionDigest({
    projectId: projA.id,
    schemaRevisionId: revA.id,
    strategy: 'CATALOG',
    sourceRevisionIds: [srcA.id],
    options: batchOpts,
    targetId: idEscBatch,
    startPage: null,
    catalogConcurrency: 1,
  })
  q.write(() => {
    q.db
      .prepare('INSERT INTO batch_extraction(id,projectId,schemaRevisionId,strategy,trial,selectionDigest,createdAt) VALUES(?,?,?,?,0,?,?)')
      .run(v6BatchId, projA.id, revA.id, 'CATALOG', v6Digest, '2026-12-17T00:00:00Z')
    q.db
      .prepare('INSERT INTO batch_extraction_member(batchId,ordinal,extractionId,sourceDocumentId,sourceRevisionId) VALUES(?,0,?,?,?)')
      .run(v6BatchId, v6Job.id, srcA.documentId, srcA.id)
  })
  const replayV6 = (await wsA.call('openBatchExtraction', {
    projectId: projA.id,
    schemaRevisionId: revA.id,
    strategy: 'CATALOG',
    sourceDocumentIds: [srcA.documentId],
    target: liveCanonBatchTarget,
  })) as { disposition: string; batchExtraction: { batchExtractionId: string } }
  assert.equal(replayV6.disposition, 'replayed', 'P4R6-6: legacy v6 %3b batch MUST replay cleanly when opened with canonical %3B')
  assert.equal(replayV6.batchExtraction.batchExtractionId, v6BatchId)

  // Case (b): The newer v7 admission with an unnormalized URL wins over
  // the older v6 admission, even though the v6 digest matches directly.
  const v7UnnormBatchId = randomUUID()
  const v7Job = q.admit('p4r6-6-v7-job', {
    ...q.get(v6Job.id).inputs, batchId: v7UnnormBatchId, selectionId: randomUUID(),
  })
  q.command(v7Job.id, 'STOP')
  const v7UnnormDigest = fingerprint({
    projectId: projA.id,
    schemaRevisionId: revA.id,
    strategy: 'CATALOG',
    sourceRevisionIds: [srcA.id],
    options: batchOpts,
    targetId: legacyLowerTarget.id,
    target: {
      id: legacyLowerTarget.id,
      provider: legacyLowerTarget.provider,
      model: legacyLowerTarget.model,
      baseUrl: legacyLowerTarget.baseUrl,
      credential: legacyLowerTarget.credential,
      contextTokens: legacyLowerTarget.contextTokens,
      maxTokens: legacyLowerTarget.maxTokens,
    },
    startPage: null,
    catalogConcurrency: 1,
  })
  q.write(() => {
    q.db
      .prepare('INSERT INTO batch_extraction(id,projectId,schemaRevisionId,strategy,trial,selectionDigest,createdAt) VALUES(?,?,?,?,0,?,?)')
      .run(v7UnnormBatchId, projA.id, revA.id, 'CATALOG', v7UnnormDigest, '2026-12-17T01:00:00Z')
    q.db
      .prepare('INSERT INTO batch_extraction_member(batchId,ordinal,extractionId,sourceDocumentId,sourceRevisionId) VALUES(?,0,?,?,?)')
      .run(v7UnnormBatchId, v7Job.id, srcA.documentId, srcA.id)
  })
  const replayV7 = (await wsA.call('openBatchExtraction', {
    projectId: projA.id,
    schemaRevisionId: revA.id,
    strategy: 'CATALOG',
    sourceDocumentIds: [srcA.documentId],
    target: liveCanonBatchTarget,
  })) as { disposition: string; batchExtraction: { batchExtractionId: string } }
  assert.equal(
    replayV7.disposition,
    'replayed',
    'P4R6-6: legacy v7 batch hashed with unnormalized %3b digest MUST replay via compatibility lookup without new paid admission',
  )
  assert.equal(replayV7.batchExtraction.batchExtractionId, v7UnnormBatchId)

  // Case (c): new PDF reading, canonical digest, original member still stores a legacy escaped URL.
  const reread = await lib.reprocess(srcA.id, true)
  assert.notEqual(reread.id, srcA.id)
  const canonicalDigest = computeBatchSelectionDigest({
    projectId: projA.id, schemaRevisionId: revA.id, strategy: 'CATALOG', sourceRevisionIds: [srcA.id],
    options: batchOpts, targetId: idEscBatch, target: liveCanonBatchTarget, startPage: null, catalogConcurrency: 1,
  })
  q.write(() => {
    q.db.prepare('UPDATE batch_extraction SET selectionDigest=? WHERE id=?').run(canonicalDigest, v7UnnormBatchId)
  })
  const historical = await wsA.call('openBatchExtraction', {
    projectId: projA.id, schemaRevisionId: revA.id, strategy: 'CATALOG',
    sourceDocumentIds: [srcA.documentId], target: liveCanonBatchTarget,
  }) as { disposition: string; batchExtraction: { batchExtractionId: string } }
  assert.equal(historical.disposition, 'replayed')
  assert.equal(historical.batchExtraction.batchExtractionId, v7UnnormBatchId)

  // --- P4R6-11: `Invalid parameter response_format: json_schema name must match ^[A-Z]+$` MUST NOT trigger prompt-only fallback or poison capability cache ---
  resetTransportCapabilityCaches()
  assert.equal(
    classifyHttp4xxError(JSON.stringify({ error: { message: 'Invalid parameter response_format: json_schema name must match ^[A-Z]+$' } })),
    null,
    'P4R6-11: schema validation constraint after ": json_schema" MUST NOT classify as structured_output',
  )
  assert.equal(
    classifyHttp4xxError(JSON.stringify({ error: { message: 'Invalid parameter response_format for model gpt-4.1: name must match ^[A-Z]+$' } })),
    null,
    'P4R6-11: validation constraint after "for model ..." MUST NOT classify as structured_output',
  )
  assert.equal(
    classifyHttp4xxError(JSON.stringify({ error: { message: 'Invalid parameter response_format: json_schema' } })),
    'structured_output',
    'P4R6-11: genuine bare ": json_schema" refusal must still classify as structured_output',
  )
  assert.equal(
    classifyHttp4xxError(JSON.stringify({ error: { message: 'Invalid parameter response_format: json_schema is not supported' } })),
    'structured_output',
    'P4R6-11: genuine ": json_schema is not supported" refusal must still classify as structured_output',
  )

  let regexValHits = 0
  const regexValUrl = await startHttpServer(t, (_req, res) => {
    regexValHits += 1
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'Invalid parameter response_format: json_schema name must match ^[A-Z]+$' } }))
  })
  await assert.rejects(
    () =>
      probe({
        providerId: 'openai-compatible',
        id: 'regex-val-model',
        baseUrl: `${regexValUrl}/v1`,
        contextTokens: 32_768,
        maxTokens: 4096,
      }),
    /incompatible_schema|provider_unavailable/,
  )
  assert.equal(regexValHits, 1, 'P4R6-11: schema-validation 400 MUST NOT retry in prompt-only mode or cache prompt-only')

  // --- P4R6-12: Explicit refusal messages containing dotted model identifiers (gemini-2.0-flash, gpt-4.1) MUST trigger fallback cleanly! ---
  assert.equal(
    isExplicitGoogleStructuredUnsupported(JSON.stringify({ error: { message: 'Unsupported responseJsonSchema for model gemini-2.0-flash.' } })),
    true,
    'P4R6-12: Google refusal with dotted model ID gemini-2.0-flash. MUST be accepted',
  )
  assert.equal(
    isExplicitGoogleStructuredUnsupported(JSON.stringify({ error: { message: 'Unsupported responseJsonSchema for model gemini-2-flash.' } })),
    true,
    'P4R6-12: Google refusal with gemini-2-flash. MUST be accepted',
  )
  assert.equal(
    classifyHttp4xxError(JSON.stringify({ error: { message: 'response_format is not supported with model gpt-4.1.' } })),
    'structured_output',
    'P4R6-12: OpenAI-compat refusal with dotted model ID gpt-4.1. MUST classify as structured_output',
  )
  assert.equal(
    classifyHttp4xxError(JSON.stringify({ error: { message: 'response_format is not supported with model gpt-4.' } })),
    'structured_output',
    'P4R6-12: OpenAI-compat refusal with gpt-4. MUST classify as structured_output',
  )

  // End-to-end mocked probe with dotted model ID refusal falls back cleanly in 2 requests!
  let dottedProbeHits = 0
  const dottedProbeUrl = await startHttpServer(t, (_req, res, bodyText) => {
    dottedProbeHits += 1
    const parsed = JSON.parse(bodyText) as {
      response_format?: unknown
      messages?: Array<{ role: string; content: string }>
    }
    if (parsed.response_format) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'response_format is not supported with model gpt-4.1.' } }))
      return
    }
    const sys = parsed.messages?.find((m) => m.role === 'system')?.content ?? ''
    const checkVal = sys.match(/"enum":\["([0-9a-f]+)"\]/)?.[1] ?? ''
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      model: 'gpt-4.1',
      choices: [{ message: { role: 'assistant', content: JSON.stringify({ title: 'Atlante', check: checkVal }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 25, completion_tokens: 12 },
    }))
  })
  await probe({
    providerId: 'openai-compatible',
    id: 'gpt-4.1',
    baseUrl: `${dottedProbeUrl}/v1`,
    contextTokens: 32_768,
    maxTokens: 4096,
  })
  assert.equal(dottedProbeHits, 2, 'P4R6-12: probe receiving "response_format is not supported with model gpt-4.1." MUST succeed via prompt-only fallback')
})

test('P4R7-1, P4R7-2, P4R7-7: external OS keychain replacement in extraction & Chat, Forget before HTTP dispatch & paginated discovery, and Batch Resume Fields rotation during Reasoning verification', async (t) => {
  resetTransportCapabilityCaches()
  const { q, lib, root, file } = fixture(t)

  // Controllable in-memory OS keychain supporting deferred getPassword hooks and external in-place replacement.
  const store = new Map<string, string>()
  let onGetPassword: ((account: string) => Promise<void> | void) | undefined
  const controlledFactory = (_service: string, account: string) => ({
    async getPassword() {
      if (onGetPassword) await onGetPassword(account)
      return store.get(account) ?? null
    },
    async setPassword(secret: string) {
      store.set(account, secret)
    },
    async deleteCredential() {
      store.delete(account)
      return true
    },
  })

  const connections = new Connections(q, root, controlledFactory, async () => 'available')
  const engine = new Engine(
    q,
    lib,
    async () => ({ finished: new Promise<void>(() => {}), control() {} }),
    () => connections.getCodexAuthEpoch(),
    (target) => connections.snapshotConfig(target),
    () => connections.getClaudeAuthEpoch(),
  )
  let transportCalls = 0
  let lastTransportApiKey: string | undefined
  const recordingComplete: typeof complete = async (cfg, req, sig, exec, beforeRetry) => {
    transportCalls += 1
    lastTransportApiKey = cfg.apiKey
    return complete(cfg, req, sig, exec, beforeRetry)
  }
  const ws = new Workspace(
    q,
    lib,
    connections,
    engine,
    new Reviews(q),
    (cfg, beforeRetry) => probe(cfg, undefined, complete, beforeRetry),
    render,
    async () => ({ ready: true }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    recordingComplete,
  )

  const proj = lib.create('P4R7-Sec')
  const src = await lib.importPDF(proj.id, file, false)
  const rev = lib.saveSchema(proj.id, {
    recordScope: 'records',
    recordDescription: 'Items',
    schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }],
  })
  lib.approve(rev.id)

  // --- P4R7-1 (a): External OS keychain replacement of Reasoning while Fields is loading aborts extraction admission ---
  const fieldsTarget = await connections.add({
    provider: 'openai-compatible',
    model: 'fields-m',
    baseUrl: 'http://127.0.0.1:41991/v1',
    apiKey: 'sk-r7-fields-orig',
    remember: true,
  })
  const reasonTarget = await connections.add({
    provider: 'openai-compatible',
    model: 'reason-m',
    baseUrl: 'http://127.0.0.1:41992/v1',
    apiKey: 'sk-r7-reason-orig',
    remember: true,
  })
  connections.assign({ extract: fieldsTarget.id, chat: fieldsTarget.id, schema: fieldsTarget.id })
  const initialCfg = (await ws.call('providerConfigLoad', {})) as {
    configRevision: number
    config: Record<string, unknown>
    extractionRoutes: Record<string, unknown>
  }
  await ws.call('providerConfigApply', {
    expectedConfigRevision: initialCfg.configRevision,
    config: initialCfg.config,
    extractionRoutes: {
      fields: { connectionId: fieldsTarget.id, modelId: fieldsTarget.model },
      reasoning: { connectionId: reasonTarget.id, modelId: reasonTarget.model },
    },
    keys: [],
    removedKeys: [],
  })
  const fieldsAcct = [...store.keys()].find((k) => store.get(k) === 'sk-r7-fields-orig')!
  const reasonAcct = [...store.keys()].find((k) => store.get(k) === 'sk-r7-reason-orig')!
  assert.ok(fieldsAcct && reasonAcct)

  const preReasonGen = connections.credentialGeneration(reasonTarget.id)
  let fieldsLoadEntered!: () => void
  const fieldsLoadGate = new Promise<void>((r) => { fieldsLoadEntered = r })
  let releaseFieldsLoad!: () => void
  const fieldsLoadWait = new Promise<void>((r) => { releaseFieldsLoad = r })
  onGetPassword = async (acct) => {
    if (acct === fieldsAcct) {
      fieldsLoadEntered()
      await fieldsLoadWait
    }
  }
  const admitPromise = ws.call('admit', {
    request: randomUUID(),
    projectId: proj.id,
    sourceIds: [src.id],
    schemaId: rev.id,
    mode: 'single',
    target: fieldsTarget,
    reasoningTarget: reasonTarget,
  })
  await fieldsLoadGate
  // Externally mutate Reasoning's OS keychain secret in place while Fields is loading.
  store.set(reasonAcct, 'sk-r7-reason-EXTERNAL-REPLACEMENT')
  onGetPassword = undefined
  releaseFieldsLoad()

  await assert.rejects(
    () => admitPromise,
    /connection_changed/,
    'P4R7-1: external OS keychain replacement of Reasoning during Fields load MUST abort admission with connection_changed',
  )
  assert.ok(
    connections.credentialGeneration(reasonTarget.id) > preReasonGen,
    'P4R7-1: external OS keychain replacement MUST advance credentialGeneration',
  )
  assert.equal(
    Number((q.db.prepare('SELECT count(*) AS n FROM job').get() as { n: number }).n),
    0,
    'P4R7-1: aborted admission must not enqueue any job',
  )

  // --- P4R7-1 (b): External OS keychain replacement during Chat initial secret screening aborts before LLM dispatch ---
  const chatTarget = await connections.add({
    provider: 'openai-compatible',
    model: 'chat-m',
    baseUrl: 'http://127.0.0.1:41993/v1',
    apiKey: 'sk-r7-chat-orig',
    remember: true,
  })
  connections.assign({ chat: chatTarget.id })
  const chatAcct = [...store.keys()].find((k) => store.get(k) === 'sk-r7-chat-orig')!
  const preChatGen = connections.credentialGeneration(chatTarget.id)
  let screeningEntered!: () => void
  const screeningGate = new Promise<void>((r) => { screeningEntered = r })
  let releaseScreening!: () => void
  const screeningWait = new Promise<void>((r) => { releaseScreening = r })
  onGetPassword = async (acct) => {
    if (acct === chatAcct) {
      screeningEntered()
      await screeningWait
    }
  }
  transportCalls = 0
  lastTransportApiKey = undefined
  const chatPromise = ws.call('schemaChat', {
    operationId: randomUUID(),
    projectId: proj.id,
    activeSourceRevisionId: src.id,
    message: 'What is in this document?',
    history: [],
    currentSchema: null,
  })
  await screeningGate
  store.set(chatAcct, 'sk-r7-chat-EXTERNAL-REPLACEMENT')
  onGetPassword = undefined
  releaseScreening()

  await assert.rejects(
    () => chatPromise,
    /connection_changed/,
    'P4R7-1: external OS keychain replacement during Chat secret screening MUST abort with connection_changed',
  )
  assert.ok(connections.credentialGeneration(chatTarget.id) > preChatGen)
  assert.equal(transportCalls, 0, 'P4R7-1: replacement key must NEVER reach transport during Chat')
  assert.equal(lastTransportApiKey, undefined)

  // --- P4R7-2 (a): Forget committing while probe pre-dispatch keychain read is held aborts with ZERO HTTP fetches ---
  const googTarget = await connections.add({
    provider: 'google',
    model: 'gemini-2.0-flash',
    apiKey: 'sk-r7-google-probe-secret',
    remember: true,
  })
  const googAcct = [...store.keys()].find((k) => store.get(k) === 'sk-r7-google-probe-secret')!
  const origFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = origFetch })

  let googleProbeFetchCount = 0
  globalThis.fetch = (async () => {
    googleProbeFetchCount += 1
    throw new Error('P4R7-2: fetch MUST NOT be called after Forget commits')
  }) as typeof fetch

  let googReadCount = 0
  let secondReadEntered!: () => void
  const secondReadGate = new Promise<void>((r) => { secondReadEntered = r })
  let releaseSecondRead!: () => void
  const secondReadWait = new Promise<void>((r) => { releaseSecondRead = r })
  onGetPassword = async (acct) => {
    if (acct === googAcct) {
      googReadCount += 1
      if (googReadCount === 2) {
        secondReadEntered()
        await secondReadWait
      }
    }
  }

  const probePromise = ws.call('probe', { id: googTarget.id })
  await secondReadGate
  // Queue Forget while the final pre-dispatch keychain read inside beforeRetry is held.
  const forgetPromise = ws.call('forget', { id: googTarget.id })
  onGetPassword = undefined
  releaseSecondRead()

  await forgetPromise
  await assert.rejects(
    () => probePromise,
    /connection_changed/,
    'P4R7-2: probe MUST reject with connection_changed when Forget commits during held pre-dispatch keychain read',
  )
  assert.equal(
    connections.listConnections().filter((c) => c.id === googTarget.id && c.state === 'active').length,
    0,
  )
  assert.equal(
    googleProbeFetchCount,
    0,
    'P4R7-2: ZERO HTTP requests with x-goog-api-key may dispatch after Forget committed',
  )

  // --- P4R7-2 (b): Paginated Google discovery invokes sync beforePage with ZERO intervening awaits before fetch ---
  const googDiscTarget = await connections.add({
    provider: 'google',
    model: 'gemini-2.0-flash',
    apiKey: 'sk-r7-google-disc-secret',
    remember: true,
  })
  const discFetchUrls: string[] = []
  let page1ForgetPromise: Promise<unknown> | undefined
  globalThis.fetch = (async (input: string | URL | Request) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    discFetchUrls.push(urlStr)
    if (discFetchUrls.length === 1) {
      // Queue Forget BEFORE returning page 1 so Forget runs in the microtask turn between
      // page 1 JSON read and page 2 beforePage() -> fetch().
      page1ForgetPromise = ws.call('forget', { id: googDiscTarget.id })
      await page1ForgetPromise
      return new Response(
        JSON.stringify({ models: [{ name: 'models/gemini-2.0-flash' }], nextPageToken: 'page-2-tok' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    throw new Error('P4R7-2: page 2 fetch MUST NOT execute after Forget committed')
  }) as typeof fetch

  await assert.rejects(
    () => ws.call('listModels', { providerId: 'google', connectionId: googDiscTarget.id }),
    /connection_changed/,
    'P4R7-2: paginated listModels MUST abort with connection_changed before page 2 after Forget',
  )
  assert.equal(discFetchUrls.length, 1, 'P4R7-2: page 2 listModels request MUST NEVER be dispatched after Forget')

  // Also test the exact microtask interleaving on providerConfigProbe(useStoredKey:true):
  // queue Forget right inside beforePage's synchronous tick window — since listHttpModels calls
  // beforePage() synchronously with ZERO awaits before fetch(), a queued Forget scheduled right
  // before page 2's read completes commits BEFORE beforePage() runs and blocks page 2 completely!
  const googProbeDiscTarget = await connections.add({
    provider: 'google',
    model: 'gemini-2.0-flash',
    apiKey: 'sk-r7-google-pcp-secret',
    remember: true,
  })
  const pcpFetchUrls: string[] = []
  globalThis.fetch = (async (input: string | URL | Request) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    pcpFetchUrls.push(urlStr)
    if (pcpFetchUrls.length === 1) {
      const payload = JSON.stringify({ models: [{ name: 'models/gemini-2.0-flash' }], nextPageToken: 'page-2-pcp' })
      // Schedule Forget without awaiting it inside fetch — it commits while readBoundedText reads the stream!
      void ws.call('forget', { id: googProbeDiscTarget.id })
      return new Response(payload, { status: 200, headers: { 'content-type': 'application/json' } })
    }
    throw new Error('P4R7-2: page 2 providerConfigProbe fetch MUST NOT execute after Forget committed')
  }) as typeof fetch
  await assert.rejects(
    () =>
      ws.call('providerConfigProbe', {
        connection: {
          id: googProbeDiscTarget.id,
          name: 'Google Probe',
          provider: 'google',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          hasKey: true,
        },
        useStoredKey: true,
      }),
    /connection_changed/,
    'P4R7-2: paginated providerConfigProbe MUST abort with connection_changed before page 2 after Forget',
  )
  assert.equal(pcpFetchUrls.length, 1, 'P4R7-2: page 2 providerConfigProbe request MUST NEVER be dispatched after Forget')
  globalThis.fetch = origFetch

  // --- P4R7-7: Batch Resume rejects cleanly when Fields credential rotates while Reasoning verifies (no cleanRestart or unknown-call clearing!) ---
  const bFieldsTarget = await connections.add({
    provider: 'openai-compatible',
    model: 'bf-model',
    baseUrl: 'http://127.0.0.1:41994/v1',
    apiKey: 'sk-r7-bf-orig',
    remember: true,
  })
  const bReasonTarget = await connections.add({
    provider: 'openai-compatible',
    model: 'br-model',
    baseUrl: 'http://127.0.0.1:41995/v1',
    apiKey: 'sk-r7-br-orig',
    remember: true,
  })
  const bFieldsAcct = [...store.keys()].find((k) => store.get(k) === 'sk-r7-bf-orig')!
  const bReasonAcct = [...store.keys()].find((k) => store.get(k) === 'sk-r7-br-orig')!

  const batchJob = q.admit(randomUUID(), {
    projectId: proj.id,
    sourceRevisionId: src.id,
    schemaRevisionId: rev.id,
    selectionId: randomUUID(),
    generation: src.generation,
    strategy: 'CATALOG',
    sourceDigest: src.digest,
    sourceSha256: src.sha256,
    sourceName: src.name,
    incompletePages: [],
    model: bFieldsTarget.model,
    target: bFieldsTarget,
    reasoningTarget: bReasonTarget,
    replayKeyVersion: 3,
    catalogConcurrency: 1,
    schema: {
      recordScope: 'records',
      recordDescription: 'Items',
      schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }],
    },
    options: { strategy: 'catalog', unified: { defaults: 12, entry_version: 13 } },
  })
  const claimedBatchJob = q.claim()!
  q.publish(claimedBatchJob, 1, {
    snapshot: {
      records: [{ title: 'Alpha' }],
      values: [
        {
          id: 'v-r7-7',
          recordId: 'r1',
          fieldId: 'f-title',
          path: ['records', 0, 'title'],
          modelValue: 'Alpha',
          selectionId: claimedBatchJob.inputs.selectionId,
          schemaRevisionId: rev.id,
          processing: 'saved',
          grounding: 'ungrounded',
          node: { id: 'f-title', type: 'string', name: 'title' },
          evidence: [],
          lineage: [],
        },
      ],
      coverage: { processingComplete: false, sourceGeneration: src.generation },
    },
    answers: {},
  })
  q.calling(q.get(batchJob.id), 'unknown-call-r7-7')
  q.command(batchJob.id, 'PAUSE')
  q.finish(q.get(batchJob.id))
  const origBatchSelId = q.get(batchJob.id).inputs.selectionId
  assert.equal(q.unknown(batchJob.id).length, 1)

  // Assign bFieldsTarget (fields) and bReasonTarget (reasoning) as the live extraction routes so
  // resumeBatch's prepared check passes and exercises the full Fields -> Reasoning verify sequence.
  const cfgBeforeAssign = (await ws.call('providerConfigLoad', {})) as {
    configRevision: number
    config: Record<string, unknown>
  }
  await ws.call('providerConfigApply', {
    expectedConfigRevision: cfgBeforeAssign.configRevision,
    config: cfgBeforeAssign.config,
    extractionRoutes: {
      fields: { connectionId: bFieldsTarget.id, modelId: bFieldsTarget.model },
      reasoning: { connectionId: bReasonTarget.id, modelId: bReasonTarget.model },
    },
    keys: [],
    removedKeys: [],
  })

  let bfReads = 0
  let applyRotationPromise: Promise<unknown> | undefined
  onGetPassword = async (acct) => {
    if (acct === bFieldsAcct) {
      bfReads += 1
      if (bfReads === 2) {
        // Queue Connections.applyProviderConfig synchronously while load(fields) holds Connections.serial
        // so it is guaranteed to commit AFTER verifyMemberTargetConfig(fields) succeeds and BEFORE
        // verifyMemberTargetConfig(reasoning) finishes!
        const liveConns = connections.listConnections().map(c => ({
          id: c.id,
          name: c.name,
          provider: c.provider,
          baseUrl: c.baseUrl,
          hasKey: c.credential !== 'none',
        }))
        applyRotationPromise = connections.applyProviderConfig({
          expectedConfigRevision: connections.getConfigRevision(),
          connections: liveConns,
          routes: {
            fields: { connectionId: bFieldsTarget.id, modelId: bFieldsTarget.model },
            reasoning: { connectionId: bReasonTarget.id, modelId: bReasonTarget.model },
          },
          keys: [{ connectionId: bFieldsTarget.id, key: 'sk-r7-bf-ROTATED', remember: true }],
          removedKeys: [],
        })
      }
    }
  }
  const preBfGen = connections.credentialGeneration(bFieldsTarget.id)
  const resumeBatchRes = (await ws.call('resumeBatch', {
    items: [
      {
        id: batchJob.id,
        cleanRestart: true,
        confirmedUnknown: true,
        target: bFieldsTarget,
        reasoningTarget: bReasonTarget,
      },
    ],
  })) as { results: Array<{ id: string; ok: boolean; code?: string }> }
  onGetPassword = undefined
  assert.ok(applyRotationPromise, 'P4R7-7: test must have queued Fields rotation during 2nd Fields load')
  assert.ok(
    connections.credentialGeneration(bFieldsTarget.id) > preBfGen,
    'P4R7-7: Fields rotation must have committed BEFORE resumeBatch finished',
  )
  await applyRotationPromise

  assert.ok(bReasonAcct)
  assert.ok(
    connections.credentialGeneration(bFieldsTarget.id) > preBfGen,
    'P4R7-7: Fields rotation must have committed before resumeBatch finished',
  )
  assert.equal(resumeBatchRes.results[0]?.ok, false, 'P4R7-7: resumeBatch MUST fail member when Fields rotates while Reasoning verifies')
  assert.equal(resumeBatchRes.results[0]?.code, 'connection_changed')
  assert.equal(q.unknown(batchJob.id).length, 1, 'P4R7-7: unknown call warning MUST NOT be cleared on rejected resumeBatch')
  assert.equal(q.get(batchJob.id).state, 'paused', 'P4R7-7: job MUST remain paused')
  assert.equal(
    q.get(batchJob.id).inputs.selectionId,
    origBatchSelId,
    'P4R7-7: replacement selection / cleanRestart boundary MUST NOT be committed',
  )
  assert.equal(q.get(batchJob.id).inputs.cleanRestartAfterVersion, undefined)
})

test('P4R7-3, P4R7-4, P4R7-9, P4R7-10, P4R7-11: pre-preference older backup & completed job restore clean-restart, requiresCleanRestart on durableRead, ordinal=1 batch replay protection, dotted model ID backtracking rejection, and bare model ID refusal acceptance', async (t) => {
  resetTransportCapabilityCaches()

  // --- P4R7-3 (a) + P4R7-9: Pre-preference v2 backup restore MUST enforce cleanRestartAfterVersion and surface requiresCleanRestart:true ---
  const v2 = legacyFixture(t, 2)
  assert.equal(
    v2.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='preference'").get(),
    undefined,
    'P4R7-3: v2 backup intentionally lacks preference table before migration',
  )
  const v2Proj = v2.createProject('V2 Restored Catalog')
  const v2Src = await v2.importPDF(v2Proj.id, v2.file)
  const v2CatDef = {
    recordScope: 'records' as const,
    recordDescription: 'Entries',
    schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' as const }],
  }
  const v2SchemaId = v2.saveLegacySchema(v2Proj.id, v2CatDef, 1).id
  const v2TargetA: Target = {
    id: randomUUID(),
    provider: 'openai-compatible',
    model: 'provider-a-v2',
    baseUrl: 'http://127.0.0.1:42001/v1',
    credential: 'none',
    contextTokens: 32_768,
    maxTokens: 4096,
  }
  const v2Job = v2.q.admit(randomUUID(), {
    projectId: v2Proj.id,
    sourceRevisionId: v2Src.id,
    schemaRevisionId: v2SchemaId,
    selectionId: randomUUID(),
    generation: v2Src.generation,
    strategy: 'CATALOG',
    sourceDigest: v2Src.digest,
    sourceSha256: v2Src.sha256,
    sourceName: v2Src.name,
    incompletePages: [],
    model: v2TargetA.model,
    target: v2TargetA,
    options: { strategy: 'catalog', unified: { defaults: 12, entry_version: 13 } },
    schema: v2CatDef,
  })
  const v2Claimed = v2.q.claim()!
  v2.q.publish(v2Claimed, 1, {
    snapshot: {
      records: [{ title: 'Provider A V2 Record' }],
      values: [
        {
          id: 'v-a-v2',
          recordId: 'r1',
          fieldId: 'f-title',
          path: ['records', 0, 'title'],
          modelValue: 'Provider A V2 Record',
          selectionId: v2Claimed.inputs.selectionId,
          schemaRevisionId: v2SchemaId,
          processing: 'saved',
          grounding: 'ungrounded',
          node: { id: 'f-title', type: 'string', name: 'title' },
          evidence: [],
          lineage: [],
        },
      ],
      coverage: { processingComplete: false, sourceGeneration: v2Src.generation },
    },
    answers: {},
  })
  v2.q.command(v2Job.id, 'PAUSE')
  v2.q.finish(v2.q.get(v2Job.id))

  const v2Tmp = mkdtempSync(join(tmpdir(), 'free-p4r7-v2-'))
  const v2BackupDir = join(v2Tmp, 'backup')
  const v2RestoredDir = join(v2Tmp, 'restored')
  backup(v2.db, v2.root, v2BackupDir)
  restore(v2BackupDir, v2RestoredDir)
  const v2RestoredDb = new DatabaseSync(join(v2RestoredDir, 'archive.sqlite'))
  t.after(() => {
    if (v2RestoredDb.isOpen) v2RestoredDb.close()
    rmSync(v2Tmp, { recursive: true, force: true })
  })
  migrate(v2RestoredDb)

  const v2Q = new Queue(v2RestoredDb)
  const v2Lib = new Library(v2Q, v2RestoredDir, v2.parse)
  const v2Conns = new Connections(v2Q, v2RestoredDir)
  const v2Eng = new Engine(v2Q, v2Lib, async () => ({ finished: Promise.resolve(), control() {} }))
  const v2Ws = new Workspace(
    v2Q,
    v2Lib,
    v2Conns,
    v2Eng,
    new Reviews(v2Q),
    async () => {},
    render,
    async () => ({ ready: true }),
  )
  const v2TargetB = await v2Conns.add({
    provider: 'openai-compatible',
    model: 'provider-b-v2',
    baseUrl: 'http://127.0.0.1:42002/v1',
  })
  const v2HeadBefore = (await v2Ws.call('durableRead', { id: v2Job.id })) as {
    controlVersion: number
    requiresCleanRestart?: boolean
  }
  assert.equal(
    v2HeadBefore.requiresCleanRestart,
    true,
    'P4R7-3 + P4R7-9: restored pre-preference v2 job MUST report requiresCleanRestart:true',
  )
  const v2Staged = (await v2Ws.call('durableSaveSelection', {
    id: v2Job.id,
    expectedVersion: v2HeadBefore.controlVersion,
    schemaRevisionId: v2SchemaId,
    target: `${v2TargetB.id}::${v2TargetB.model}`,
  })) as { selectionId: string; controlVersion: number }
  const v2HeadStaged = (await v2Ws.call('durableRead', { id: v2Job.id })) as { requiresCleanRestart?: boolean }
  assert.equal(v2HeadStaged.requiresCleanRestart, true)
  await assert.rejects(
    () =>
      v2Ws.call('durableAdoptSelection', {
        id: v2Job.id,
        expectedVersion: v2Staged.controlVersion,
        selectionId: v2Staged.selectionId,
        reprocessValueIds: ['v-a-v2'],
      }),
    /selection_invalid/,
    'P4R7-3: pre-preference restored backup MUST reject selective reprocessing of pre-restore values',
  )
  await v2Ws.call('durableAdoptSelection', {
    id: v2Job.id,
    expectedVersion: v2Staged.controlVersion,
    selectionId: v2Staged.selectionId,
    reprocessValueIds: [],
  })
  const v2Adopted = v2Q.selection(v2Job.id, v2Staged.selectionId)!
  assert.equal(v2Adopted.historicalSnapshot, null, 'P4R7-3: adopted selection on restored v2 job MUST NOT retain historicalSnapshot')
  assert.equal(v2Adopted.inputs.cleanRestartAfterVersion, 1, 'P4R7-3: adopted selection MUST enforce cleanRestartAfterVersion=1')

  // --- P4R7-3 (b) + P4R7-9: Current-format COMPLETED extraction reopened via Change inputs after restore ---
  const { q, lib, db, root, parse, file } = fixture(t)
  const conns = new Connections(q, root)
  const eng = new Engine(q, lib, async () => ({ finished: Promise.resolve(), control() {} }))
  const ws = new Workspace(
    q,
    lib,
    conns,
    eng,
    new Reviews(q),
    async () => {},
    render,
    async () => ({ ready: true }),
  )
  const proj = lib.create('Completed Restore Project')
  const src = await lib.importPDF(proj.id, file, false)
  const rev = lib.saveSchema(proj.id, v2CatDef)
  lib.approve(rev.id)
  const targetA = await conns.add({
    provider: 'openai-compatible',
    model: 'provider-a-cur',
    baseUrl: 'http://127.0.0.1:42003/v1',
  })
  const targetB = await conns.add({
    provider: 'openai-compatible',
    model: 'provider-b-cur',
    baseUrl: 'http://127.0.0.1:42004/v1',
  })
  const curJob = q.admit(randomUUID(), {
    projectId: proj.id,
    sourceRevisionId: src.id,
    schemaRevisionId: rev.id,
    selectionId: randomUUID(),
    generation: src.generation,
    strategy: 'CATALOG',
    sourceDigest: src.digest,
    sourceSha256: src.sha256,
    sourceName: src.name,
    incompletePages: [],
    model: targetA.model,
    target: targetA,
    replayKeyVersion: 3,
    catalogConcurrency: 1,
    schema: v2CatDef,
    options: { strategy: 'catalog', unified: { defaults: 12, entry_version: 13 } },
  })
  const curClaimed = q.claim()!
  q.publish(
    curClaimed,
    1,
    {
      snapshot: {
        records: [{ title: 'Completed Provider A' }],
        values: [
          {
            id: 'v-a-comp',
            recordId: 'r1',
            fieldId: 'f-title',
            path: ['records', 0, 'title'],
            modelValue: 'Completed Provider A',
            selectionId: curClaimed.inputs.selectionId,
            schemaRevisionId: rev.id,
            processing: 'saved',
            grounding: 'ungrounded',
            node: { id: 'f-title', type: 'string', name: 'title' },
            evidence: [],
            lineage: [],
          },
        ],
        coverage: { processingComplete: true, sourceGeneration: src.generation },
      },
      answers: {},
    },
    true,
  )
  assert.equal(q.get(curJob.id).state, 'complete')

  // Ordinary non-restored completed job reports requiresCleanRestart:false!
  const nonRestoredHead = (await ws.call('durableRead', { id: curJob.id })) as { requiresCleanRestart?: boolean }
  assert.equal(nonRestoredHead.requiresCleanRestart, false, 'P4R7-9: non-restored job MUST report requiresCleanRestart:false')

  const curTmp = mkdtempSync(join(tmpdir(), 'free-p4r7-comp-'))
  const curBackup = join(curTmp, 'backup')
  const curRestored = join(curTmp, 'restored')
  backup(db, root, curBackup)
  restore(curBackup, curRestored)
  const curRestoredDb = new DatabaseSync(join(curRestored, 'archive.sqlite'))
  t.after(() => {
    if (curRestoredDb.isOpen) curRestoredDb.close()
    rmSync(curTmp, { recursive: true, force: true })
  })
  migrate(curRestoredDb)

  const rQ = new Queue(curRestoredDb)
  const rLib = new Library(rQ, curRestored, parse)
  const rConns = new Connections(rQ, curRestored)
  const rEng = new Engine(rQ, rLib, async () => ({ finished: Promise.resolve(), control() {} }))
  const rWs = new Workspace(
    rQ,
    rLib,
    rConns,
    rEng,
    new Reviews(rQ),
    async () => {},
    render,
    async () => ({ ready: true }),
  )
  const rTargetB = await rConns.add({
    provider: 'openai-compatible',
    model: 'provider-b-restored',
    baseUrl: 'http://127.0.0.1:42005/v1',
  })
  const rHead = (await rWs.call('durableRead', { id: curJob.id })) as {
    controlVersion: number
    requiresCleanRestart?: boolean
  }
  assert.equal(
    rHead.requiresCleanRestart,
    true,
    'P4R7-3 + P4R7-9: restored COMPLETED job MUST report requiresCleanRestart:true',
  )
  const rStaged = (await rWs.call('durableSaveSelection', {
    id: curJob.id,
    expectedVersion: rHead.controlVersion,
    schemaRevisionId: rev.id,
    target: `${rTargetB.id}::${rTargetB.model}`,
  })) as { selectionId: string; controlVersion: number }
  await assert.rejects(
    () =>
      rWs.call('durableAdoptSelection', {
        id: curJob.id,
        expectedVersion: rStaged.controlVersion,
        selectionId: rStaged.selectionId,
        reprocessValueIds: ['v-a-comp'],
      }),
    /selection_invalid/,
    'P4R7-3: reopened restored completed job MUST reject selective reprocessing',
  )
  await rWs.call('durableAdoptSelection', {
    id: curJob.id,
    expectedVersion: rStaged.controlVersion,
    selectionId: rStaged.selectionId,
    reprocessValueIds: [],
  })
  const rAdopted = rQ.selection(curJob.id, rStaged.selectionId)!
  assert.equal(rAdopted.historicalSnapshot, null, 'P4R7-3: reopened restored completed job MUST clear historicalSnapshot')
  assert.equal(rAdopted.inputs.cleanRestartAfterVersion, 1, 'P4R7-3: reopened restored completed job MUST stamp cleanRestartAfterVersion=1')
  assert.equal(rQ.get(curJob.id).state, 'paused')

  // --- P4R7-4: Compatibility batch lookup MUST NOT replay a batch admitted on Provider A after Change inputs switched it to Provider B ---
  const proj4 = lib.create('Batch Replay A vs B')
  const src4 = await lib.importPDF(proj4.id, file, false)
  const rev4 = lib.saveSchema(proj4.id, v2CatDef)
  lib.approve(rev4.id)
  let origSelectionAId = ''
  const eng4 = new Engine(q, lib, async (runningJob) => {
    if (!origSelectionAId) origSelectionAId = runningJob.inputs.selectionId
    return {
      finished: Promise.resolve().then(() => {
        q.publish(
          runningJob,
          1,
          {
            snapshot: {
              records: [{ title: 'Value From A' }],
              values: [
                {
                  id: 'v-batch-a',
                  recordId: 'r1',
                  fieldId: 'f-title',
                  path: ['records', 0, 'title'],
                  modelValue: 'Value From A',
                  selectionId: origSelectionAId,
                  schemaRevisionId: rev4.id,
                  processing: 'saved',
                  grounding: 'ungrounded',
                  node: { id: 'f-title', type: 'string', name: 'title' },
                  evidence: [],
                  lineage: [],
                },
              ],
              coverage: { processingComplete: true, sourceGeneration: src4.generation },
            },
            answers: {},
          },
          true,
        )
      }),
      control() {},
    }
  })
  const ws4 = new Workspace(
    q,
    lib,
    conns,
    eng4,
    new Reviews(q),
    async () => {},
    render,
    async () => ({ ready: true }),
  )

  // Step 1 & 2: Admit 1-doc Catalog batch against Provider A and complete records with A
  conns.assign({ extract: targetA.id })
  const openedA = (await ws4.call('openBatchExtraction', {
    projectId: proj4.id,
    schemaRevisionId: rev4.id,
    strategy: 'CATALOG',
    sourceDocumentIds: [src4.documentId],
    target: targetA,
  })) as {
    disposition: string
    batchExtraction: { batchExtractionId: string; members: Array<{ extractionId: string }> }
  }
  assert.equal(openedA.disposition, 'created')
  const batchAId = openedA.batchExtraction.batchExtractionId
  const memberAJobId = openedA.batchExtraction.members[0]!.extractionId
  await eng4.idle()
  assert.equal(q.get(memberAJobId).state, 'complete')

  // Step 3: Change inputs to Provider B, preserving A's completed value, and complete
  const head4 = (await ws4.call('durableRead', { id: memberAJobId })) as { controlVersion: number }
  const staged4 = (await ws4.call('durableSaveSelection', {
    id: memberAJobId,
    expectedVersion: head4.controlVersion,
    schemaRevisionId: rev4.id,
    target: `${targetB.id}::${targetB.model}`,
  })) as { selectionId: string; controlVersion: number }
  await ws4.call('durableAdoptSelection', {
    id: memberAJobId,
    expectedVersion: staged4.controlVersion,
    selectionId: staged4.selectionId,
    reprocessValueIds: [],
  })
  conns.assign({ extract: targetB.id })
  await ws4.call('resume', { id: memberAJobId, confirmedUnknown: false })
  await eng4.idle()
  assert.equal(q.get(memberAJobId).state, 'complete')

  // Step 4: Open new unforced batch against Provider B -> MUST NOT replay Provider A's batch!
  const openedB = (await ws4.call('openBatchExtraction', {
    projectId: proj4.id,
    schemaRevisionId: rev4.id,
    strategy: 'CATALOG',
    sourceDocumentIds: [src4.documentId],
    target: targetB,
  })) as { disposition: string; batchExtraction: { batchExtractionId: string } }
  await eng4.idle()
  assert.equal(
    openedB.disposition,
    'created',
    'P4R7-4: unforced batch on Provider B MUST NOT replay a batch originally admitted against Provider A',
  )
  assert.notEqual(openedB.batchExtraction.batchExtractionId, batchAId)

  // --- P4R7-10: Dotted model ID must NEVER backtrack on `.` as a sentence boundary to accept trailing schema validation errors ---
  resetTransportCapabilityCaches()
  const p4r7_10Msg = JSON.stringify({
    error: { message: 'Invalid parameter response_format for model gpt-4.1: all fields must be required' },
  })
  assert.equal(
    classifyHttp4xxError(p4r7_10Msg),
    null,
    'P4R7-10: dotted model ID with ": all fields must be required" MUST NOT classify as structured_output',
  )
  assert.equal(
    classifyHttp4xxError(p4r7_10Msg, 'gpt-4.1'),
    null,
    'P4R7-10: dotted model ID with configured modelId MUST still reject ": all fields must be required"',
  )
  assert.equal(
    classifyHttp4xxError(
      JSON.stringify({
        error: { message: 'Invalid parameter response_format for model gpt-4.1: custom schema rule failed' },
      }),
      'gpt-4.1',
    ),
    null,
    'P4R7-10: dotted model ID with arbitrary trailing validation constraint MUST NOT classify as structured_output',
  )

  let backtrackProbeHits = 0
  let sawPromptOnlyRetry = false
  const backtrackUrl = await startHttpServer(t, (_req, res, bodyText) => {
    backtrackProbeHits += 1
    const parsed = JSON.parse(bodyText) as { response_format?: unknown }
    if (!parsed.response_format) sawPromptOnlyRetry = true
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(p4r7_10Msg)
  })
  const backtrackCfg: ModelConfig = {
    providerId: 'openai-compatible',
    id: 'gpt-4.1',
    baseUrl: `${backtrackUrl}/v1`,
    contextTokens: 32_768,
    maxTokens: 4096,
  }
  await assert.rejects(() => probe(backtrackCfg), /incompatible_schema/)
  await assert.rejects(() => probe(backtrackCfg), /incompatible_schema/)
  assert.equal(backtrackProbeHits, 2, 'P4R7-10: two probes must make 1 native attempt each with ZERO prompt-only retries')
  assert.equal(sawPromptOnlyRetry, false, 'P4R7-10: capability cache MUST NOT be poisoned into prompt-only mode')

  // --- P4R7-11: Explicit structured-output refusals with bare model IDs MUST activate fallback cleanly ---
  resetTransportCapabilityCaches()
  assert.equal(
    classifyHttp4xxError(JSON.stringify({ error: { message: 'response_format is not supported with gpt-4.1.' } })),
    'structured_output',
    'P4R7-11: bare model ID "with gpt-4.1." MUST classify as structured_output',
  )
  assert.equal(
    isExplicitGoogleStructuredUnsupported(
      JSON.stringify({ error: { message: 'Unsupported responseJsonSchema for gemini-2.0-flash.' } }),
    ),
    true,
    'P4R7-11: Google bare model ID "for gemini-2.0-flash." MUST classify as structured_output unsupported',
  )
  assert.equal(
    classifyHttp4xxError(
      JSON.stringify({ error: { message: 'response_format is not supported with custom-internal-llm.' } }),
      'custom-internal-llm',
    ),
    'structured_output',
    'P4R7-11: configured bare modelId MUST be recognized in deployment scope',
  )
  assert.equal(
    isExplicitOllamaStructuredUnsupported(
      JSON.stringify({ error: 'format parameter is not supported for qwen2.5:14b.' }),
      'qwen2.5:14b',
    ),
    true,
    'P4R7-11: Ollama colon-tagged bare model ID "for qwen2.5:14b." MUST classify as unsupported',
  )

  let bareOpenAiHits = 0
  const bareOpenAiUrl = await startHttpServer(t, (_req, res, bodyText) => {
    bareOpenAiHits += 1
    const parsed = JSON.parse(bodyText) as {
      response_format?: unknown
      messages?: Array<{ role: string; content: string }>
    }
    if (parsed.response_format) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'response_format is not supported with gpt-4.1.' } }))
      return
    }
    const sys = parsed.messages?.find((m) => m.role === 'system')?.content ?? ''
    const checkVal = sys.match(/"enum":\["([0-9a-f]+)"\]/)?.[1] ?? ''
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        model: 'gpt-4.1',
        choices: [{ message: { role: 'assistant', content: JSON.stringify({ title: 'Atlante', check: checkVal }) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 25, completion_tokens: 12 },
      }),
    )
  })
  await probe({
    providerId: 'openai-compatible',
    id: 'gpt-4.1',
    baseUrl: `${bareOpenAiUrl}/v1`,
    contextTokens: 32_768,
    maxTokens: 4096,
  })
  assert.equal(bareOpenAiHits, 2, 'P4R7-11: OpenAI-compat probe with bare "with gpt-4.1." refusal MUST succeed via prompt-only fallback')

  // Google probe with bare "Unsupported responseJsonSchema for gemini-2.0-flash." refusal falls back cleanly in 2 hits!
  const origFetch2 = globalThis.fetch
  t.after(() => { globalThis.fetch = origFetch2 })
  let bareGoogleHits = 0
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    bareGoogleHits += 1
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      generationConfig?: { responseJsonSchema?: unknown }
      systemInstruction?: { parts?: Array<{ text?: string }> }
    }
    if (body.generationConfig?.responseJsonSchema) {
      return new Response(
        JSON.stringify({ error: { message: 'Unsupported responseJsonSchema for gemini-2.0-flash.' } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )
    }
    const sys = body.systemInstruction?.parts?.[0]?.text ?? ''
    const checkVal = sys.match(/"enum":\["([0-9a-f]+)"\]/)?.[1] ?? ''
    return new Response(
      JSON.stringify({
        candidates: [
          {
            finishReason: 'STOP',
            content: { parts: [{ text: JSON.stringify({ title: 'Atlante', check: checkVal }) }] },
          },
        ],
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }) as typeof fetch
  await probe({
    providerId: 'google',
    id: 'gemini-2.0-flash',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'sk-r7-google-bare-fallback',
    contextTokens: 32_768,
    maxTokens: 4096,
  })
  assert.equal(bareGoogleHits, 2, 'P4R7-11: Google probe with bare "for gemini-2.0-flash." refusal MUST succeed via prompt-only fallback')
})

test('P4R8-1, P4R8-2, P4R8-7, P4R8-9, P4R8-10: pre-autosave credentialGenerations pin, intermediate-provider provenance on replay, preflight rollback preserving unknown outcomes & selection, property validation fallback rejection, and Ollama custom:latest. refusal acceptance', async (t) => {
  resetTransportCapabilityCaches()
  const { q, lib, root, file } = fixture(t)

  const store = new Map<string, string>()
  let onGetPassword: ((account: string) => Promise<void> | void) | undefined
  const controlledFactory = (_service: string, account: string) => ({
    async getPassword() {
      if (onGetPassword) await onGetPassword(account)
      return store.get(account) ?? null
    },
    async setPassword(secret: string) {
      store.set(account, secret)
    },
    async deleteCredential() {
      store.delete(account)
      return true
    },
  })

  const connections = new Connections(q, root, controlledFactory, async () => 'available')
  let transportCalls = 0
  const recordingComplete: typeof complete = async (cfg, req, sig, exec, beforeRetry) => {
    transportCalls += 1
    return complete(cfg, req, sig, exec, beforeRetry)
  }

  // --- P4R8-1: Template autosave observing external OS keychain rotation MUST reject subsequent Chat/editSchema with connection_changed ---
  const noopEngine = new Engine(
    q,
    lib,
    async () => ({ finished: new Promise<void>(() => {}), control() {} }),
    () => connections.getCodexAuthEpoch(),
    (target) => connections.snapshotConfig(target),
    () => connections.getClaudeAuthEpoch(),
  )
  const ws = new Workspace(
    q,
    lib,
    connections,
    noopEngine,
    new Reviews(q),
    async () => {},
    render,
    async () => ({ ready: true }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    recordingComplete,
  )

  const proj = lib.create('P4R8 Project')
  const src = await lib.importPDF(proj.id, file, false)
  const catDef = {
    recordScope: 'records' as const,
    recordDescription: 'Entries',
    schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' as const }],
  }
  const initRev = (await ws.call('initializeSchemaRevision', {
    projectId: proj.id,
    name: 'Catalog Template',
    origin: 'researcher-edit',
    definition: catDef,
  })) as { id: string; extractionSchemaId: string; revisionNumber: number }
  lib.approve(initRev.id)

  const chatTarget = await connections.add({
    provider: 'openai-compatible',
    model: 'chat-r8',
    baseUrl: 'http://127.0.0.1:42101/v1',
    apiKey: 'sk-r8-chat-orig-A',
    remember: true,
  })
  connections.assign({ chat: chatTarget.id, schema: chatTarget.id, extract: chatTarget.id })
  const chatAcct = [...store.keys()].find((k) => store.get(k) === 'sk-r8-chat-orig-A')!
  assert.ok(chatAcct)

  const stateBefore = (await ws.call('state', { projectId: proj.id })) as {
    credentialGenerations: Record<string, number>
  }
  const genBeforeAutosave = stateBefore.credentialGenerations[chatTarget.id]
  assert.equal(genBeforeAutosave, 1, 'P4R8-1: Workspace.state() must expose active credentialGenerations')
  const preAutosaveGens = { [chatTarget.id]: genBeforeAutosave! }

  // Externally replace remembered credential A -> B while appendSchemaRevision runs secret screening.
  onGetPassword = async (acct) => {
    if (acct === chatAcct) {
      store.set(chatAcct, 'sk-r8-chat-REPLACED-B')
    }
  }
  const appended = (await ws.call('appendSchemaRevision', {
    projectId: proj.id,
    extractionSchemaId: initRev.extractionSchemaId,
    baseRevisionId: initRev.id,
    origin: 'researcher-edit',
    summary: 'Autosaved draft before chat',
    definition: {
      ...catDef,
      schemaNodes: [
        ...catDef.schemaNodes,
        { id: 'f-author', name: 'author', type: 'string' },
      ],
    },
  })) as { id: string }
  onGetPassword = undefined
  assert.ok(appended.id)
  assert.equal(
    connections.credentialGeneration(chatTarget.id),
    2,
    'P4R8-1: appendSchemaRevision screening must have detected external replacement and advanced generation 1->2',
  )

  transportCalls = 0
  await assert.rejects(
    () =>
      ws.call('editSchema', {
        operationId: randomUUID(),
        projectId: proj.id,
        instruction: 'Add a year field',
        currentSchema: catDef,
        activeSourceRevisionId: src.id,
        expectedTarget: chatTarget,
        expectedSchemaTarget: chatTarget,
        expectedCredentialGenerations: preAutosaveGens,
      }),
    /connection_changed/,
    'P4R8-1: editSchema MUST reject with connection_changed when credentialGeneration advanced during autosave',
  )
  await assert.rejects(
    () =>
      ws.call('schemaChat', {
        operationId: randomUUID(),
        projectId: proj.id,
        message: 'Summarize this template',
        history: [],
        currentSchema: catDef,
        activeSourceRevisionId: src.id,
        expectedTarget: chatTarget,
        expectedSchemaTarget: chatTarget,
        expectedCredentialGenerations: preAutosaveGens,
      }),
    /connection_changed/,
    'P4R8-1: schemaChat MUST reject with connection_changed when credentialGeneration advanced during autosave',
  )
  assert.equal(transportCalls, 0, 'P4R8-1: replacement credential B must NEVER be dispatched by editSchema or schemaChat')

  // --- P4R8-2: Reopen the admission on A while retaining the provenance of values produced by B ---
  const targetA = await connections.add({
    provider: 'openai-compatible',
    model: 'prov-a-r8',
    baseUrl: 'http://127.0.0.1:42102/v1',
  })
  const targetB = await connections.add({
    provider: 'openai-compatible',
    model: 'prov-b-r8',
    baseUrl: 'http://127.0.0.1:42103/v1',
  })
  const proj2 = lib.create('P4R8 Batch A-B-A')
  const src2 = await lib.importPDF(proj2.id, file, false)
  const rev2 = lib.saveSchema(proj2.id, catDef)
  lib.approve(rev2.id)

  let phase: 'pause-a' | 'complete-b' | 'complete-a-preserving-b' | 'complete-fresh' = 'pause-a'
  let selectionBId = ''
  const eng2 = new Engine(q, lib, async (runningJob) => {
    if (phase === 'pause-a') {
      // Pause before A produces any checkpoint (version stays 0).
      return {
        finished: Promise.resolve().then(() => {
          q.command(runningJob.id, 'PAUSE')
        }),
        control() {},
      }
    }
    if (phase === 'complete-b') {
      selectionBId = runningJob.inputs.selectionId
      return {
        finished: Promise.resolve().then(() => {
          q.publish(
            runningJob,
            1,
            {
              snapshot: {
                records: [{ title: 'Produced Entirely By B' }],
                values: [
                  {
                    id: 'v-produced-by-b',
                    recordId: 'r1',
                    fieldId: 'f-title',
                    path: ['records', 0, 'title'],
                    modelValue: 'Produced Entirely By B',
                    selectionId: selectionBId,
                    schemaRevisionId: rev2.id,
                    processing: 'saved',
                    grounding: 'ungrounded',
                    node: { id: 'f-title', type: 'string', name: 'title' },
                    evidence: [],
                    lineage: [],
                  },
                ],
                coverage: { processingComplete: true, sourceGeneration: src2.generation },
              },
              answers: {},
            },
            true,
          )
        }),
        control() {},
      }
    }
    if (phase === 'complete-a-preserving-b') {
      // Reopened under A while preserving B's completed value (carrying selectionId = selectionBId).
      return {
        finished: Promise.resolve().then(() => {
          q.publish(
            runningJob,
            1,
            {
              snapshot: {
                records: [{ title: 'Produced Entirely By B' }],
                values: [
                  {
                    id: 'v-produced-by-b',
                    recordId: 'r1',
                    fieldId: 'f-title',
                    path: ['records', 0, 'title'],
                    modelValue: 'Produced Entirely By B',
                    selectionId: selectionBId,
                    schemaRevisionId: rev2.id,
                    processing: 'saved',
                    grounding: 'ungrounded',
                    node: { id: 'f-title', type: 'string', name: 'title' },
                    evidence: [],
                    lineage: [],
                  },
                ],
                coverage: { processingComplete: true, sourceGeneration: src2.generation },
              },
              answers: {},
            },
            true,
          )
        }),
        control() {},
      }
    }
    return {
      finished: Promise.resolve().then(() => {
        q.publish(
          runningJob,
          1,
          {
            snapshot: {
              records: [{ title: 'Fresh A' }],
              values: [
                {
                  id: 'v-fresh-a',
                  recordId: 'r1',
                  fieldId: 'f-title',
                  path: ['records', 0, 'title'],
                  modelValue: 'Fresh A',
                  selectionId: runningJob.inputs.selectionId,
                  schemaRevisionId: rev2.id,
                  processing: 'saved',
                  grounding: 'ungrounded',
                  node: { id: 'f-title', type: 'string', name: 'title' },
                  evidence: [],
                  lineage: [],
                },
              ],
              coverage: { processingComplete: true, sourceGeneration: src2.generation },
            },
            answers: {},
          },
          true,
        )
      }),
      control() {},
    }
  })
  const ws2 = new Workspace(
    q,
    lib,
    connections,
    eng2,
    new Reviews(q),
    async () => {},
    render,
    async () => ({ ready: true }),
  )

  // Step 1 & 2: Admit against A, pause before any checkpoint.
  connections.assign({ extract: targetA.id })
  const openedA = (await ws2.call('openBatchExtraction', {
    projectId: proj2.id,
    schemaRevisionId: rev2.id,
    strategy: 'CATALOG',
    sourceDocumentIds: [src2.documentId],
    target: targetA,
  })) as {
    disposition: string
    batchExtraction: { batchExtractionId: string; members: Array<{ extractionId: string }> }
  }
  assert.equal(openedA.disposition, 'created')
  const batchAId = openedA.batchExtraction.batchExtractionId
  const jobAId = openedA.batchExtraction.members[0]!.extractionId
  await eng2.idle()
  assert.equal(q.get(jobAId).state, 'paused')
  assert.equal(q.get(jobAId).version, 0)

  // Step 3: Change inputs to B and complete extraction.
  const headP0 = (await ws2.call('durableRead', { id: jobAId })) as { controlVersion: number }
  const stagedB = (await ws2.call('durableSaveSelection', {
    id: jobAId,
    expectedVersion: headP0.controlVersion,
    schemaRevisionId: rev2.id,
    target: `${targetB.id}::${targetB.model}`,
  })) as { selectionId: string; controlVersion: number }
  await ws2.call('durableAdoptSelection', {
    id: jobAId,
    expectedVersion: stagedB.controlVersion,
    selectionId: stagedB.selectionId,
    reprocessValueIds: [],
  })
  connections.assign({ extract: targetB.id })
  phase = 'complete-b'
  await ws2.call('resume', { id: jobAId, confirmedUnknown: false })
  await eng2.idle()
  assert.equal(q.get(jobAId).state, 'complete')
  assert.equal(q.get(jobAId).version, 1)

  // Step 4: Reopen and change back to A preserving B's completed values.
  const headB = (await ws2.call('durableRead', { id: jobAId })) as { controlVersion: number }
  const stagedBackA = (await ws2.call('durableSaveSelection', {
    id: jobAId,
    expectedVersion: headB.controlVersion,
    schemaRevisionId: rev2.id,
    target: `${targetA.id}::${targetA.model}`,
  })) as { selectionId: string; controlVersion: number }
  await ws2.call('durableAdoptSelection', {
    id: jobAId,
    expectedVersion: stagedBackA.controlVersion,
    selectionId: stagedBackA.selectionId,
    reprocessValueIds: [],
  })
  connections.assign({ extract: targetA.id })
  phase = 'complete-a-preserving-b'
  await ws2.call('resume', { id: jobAId, confirmedUnknown: false })
  await eng2.idle()
  assert.equal(q.get(jobAId).state, 'complete')
  assert.equal(q.get(jobAId).version, 2)

  // Step 5: Reopening A is free. B's retained value is still attributed to B.
  phase = 'complete-fresh'
  const requestedA = {
    projectId: proj2.id,
    schemaRevisionId: rev2.id,
    strategy: 'CATALOG',
    sourceDocumentIds: [src2.documentId],
    target: targetA,
  }
  const openedA2 = await ws2.call('openBatchExtraction', requestedA) as {
    disposition: string
    batchExtraction: { batchExtractionId: string; members: Array<{ extractionId: string; inputsRevised?: boolean }> }
  }
  await eng2.idle()
  assert.equal(openedA2.disposition, 'replayed')
  assert.equal(openedA2.batchExtraction.batchExtractionId, batchAId)
  assert.equal(openedA2.batchExtraction.members[0]!.extractionId, jobAId)
  assert.equal(openedA2.batchExtraction.members[0]!.inputsRevised, true)
  assert.equal(q.get(jobAId).version, 2)
  assert.equal(q.latest(jobAId, 2)?.snapshot.values[0]?.selectionId, selectionBId)
  assert.equal(q.selection(jobAId, selectionBId)?.inputs.model, targetB.model)

  const freshA = await ws2.call('openBatchExtraction', { ...requestedA, force: true }) as typeof openedA2
  await eng2.idle()
  assert.equal(freshA.disposition, 'created')
  assert.notEqual(freshA.batchExtraction.batchExtractionId, batchAId)
  assert.ok(!freshA.batchExtraction.members[0]!.inputsRevised)
  assert.equal(q.latest(freshA.batchExtraction.members[0]!.extractionId, 1)?.snapshot.values[0]?.modelValue, 'Fresh A')

  // --- P4R8-7: External Fields OS keychain replacement while Reasoning verifies during Batch Resume MUST preserve unknown outcomes & prior selection on preflight rejection ---
  const r7Fields = await connections.add({
    provider: 'openai-compatible',
    model: 'r8-7-fields',
    baseUrl: 'http://127.0.0.1:42104/v1',
    apiKey: 'sk-r8-7-fields-ORIG',
    remember: true,
  })
  const r7Reason = await connections.add({
    provider: 'openai-compatible',
    model: 'r8-7-reason',
    baseUrl: 'http://127.0.0.1:42105/v1',
    apiKey: 'sk-r8-7-reason-ORIG',
    remember: true,
  })
  const r7FieldsAcct = [...store.keys()].find((k) => store.get(k) === 'sk-r8-7-fields-ORIG')!
  const r7ReasonAcct = [...store.keys()].find((k) => store.get(k) === 'sk-r8-7-reason-ORIG')!
  assert.ok(r7FieldsAcct && r7ReasonAcct)

  // Engine simulating production server.ts preflight (loads Fields fresh from OS keychain and verifies admissionPin).
  let preflightErrorsSeen: string[] = []
  const eng7 = new Engine(
    q,
    lib,
    async (runningJob, _source, _signal, admissionPin) => {
      if (admissionPin?.invalidated) {
        preflightErrorsSeen.push('connection_changed')
        throw Error('connection_changed')
      }
      const fTarget = runningJob.inputs.target as Target
      const preGen = connections.credentialGeneration(fTarget.id)
      const loadedF = await connections.load(fTarget, { allowHistoricalTarget: true })
      if (
        admissionPin?.invalidated ||
        connections.credentialGeneration(fTarget.id) !== preGen ||
        (admissionPin?.initialConfig && loadedF.apiKey !== admissionPin.initialConfig.apiKey)
      ) {
        preflightErrorsSeen.push('connection_changed')
        throw Error('connection_changed')
      }
      return { finished: Promise.resolve(), control() {} }
    },
    () => connections.getCodexAuthEpoch(),
    (tTarget) => connections.snapshotConfig(tTarget),
    () => connections.getClaudeAuthEpoch(),
  )
  const ws7 = new Workspace(
    q,
    lib,
    connections,
    eng7,
    new Reviews(q),
    async () => {},
    render,
    async () => ({ ready: true }),
  )
  const cfg7 = (await ws7.call('providerConfigLoad', {})) as {
    configRevision: number
    config: Record<string, unknown>
  }
  await ws7.call('providerConfigApply', {
    expectedConfigRevision: cfg7.configRevision,
    config: cfg7.config,
    extractionRoutes: {
      fields: { connectionId: r7Fields.id, modelId: r7Fields.model },
      reasoning: { connectionId: r7Reason.id, modelId: r7Reason.model },
    },
    keys: [],
    removedKeys: [],
  })

  const proj7 = lib.create('P4R8-7 Rollback')
  const src7 = await lib.importPDF(proj7.id, file, false)
  const rev7 = lib.saveSchema(proj7.id, catDef)
  lib.approve(rev7.id)
  const job7 = q.admit(randomUUID(), {
    projectId: proj7.id,
    sourceRevisionId: src7.id,
    schemaRevisionId: rev7.id,
    selectionId: randomUUID(),
    generation: src7.generation,
    strategy: 'CATALOG',
    sourceDigest: src7.digest,
    sourceSha256: src7.sha256,
    sourceName: src7.name,
    incompletePages: [],
    model: r7Fields.model,
    target: r7Fields,
    reasoningTarget: r7Reason,
    replayKeyVersion: 3,
    catalogConcurrency: 1,
    schema: catDef,
    options: { strategy: 'catalog', unified: { defaults: 12, entry_version: 13 } },
  })
  const claimed7 = q.claim()!
  q.publish(claimed7, 1, {
    snapshot: {
      records: [{ title: 'Checkpoint 1' }],
      values: [
        {
          id: 'v-r8-7',
          recordId: 'r1',
          fieldId: 'f-title',
          path: ['records', 0, 'title'],
          modelValue: 'Checkpoint 1',
          selectionId: claimed7.inputs.selectionId,
          schemaRevisionId: rev7.id,
          processing: 'saved',
          grounding: 'ungrounded',
          node: { id: 'f-title', type: 'string', name: 'title' },
          evidence: [],
          lineage: [],
        },
      ],
      coverage: { processingComplete: false, sourceGeneration: src7.generation },
    },
    answers: {},
  })
  q.calling(q.get(job7.id), 'unknown-call-r8-7')
  q.command(job7.id, 'PAUSE')
  q.finish(q.get(job7.id))
  const origSel7Id = q.get(job7.id).inputs.selectionId
  assert.deepEqual(q.unknown(job7.id), ['unknown-call-r8-7'])

  // Allow initial batch-level captures + final Fields read, then externally mutate Fields in OS keychain
  // WHILE final Reasoning verification (2nd Reasoning read) is pending!
  let brReads = 0
  onGetPassword = async (acct) => {
    if (acct === r7ReasonAcct) {
      brReads += 1
      if (brReads === 2) {
        store.set(r7FieldsAcct, 'sk-r8-7-fields-EXTERNAL-REPLACED')
      }
    }
  }
  preflightErrorsSeen = []
  await ws7.call('resumeBatch', {
    items: [
      {
        id: job7.id,
        cleanRestart: true,
        confirmedUnknown: true,
        target: r7Fields,
        reasoningTarget: r7Reason,
      },
    ],
  })
  onGetPassword = undefined
  await eng7.idle()

  assert.deepEqual(preflightErrorsSeen, ['connection_changed'])
  assert.equal(q.get(job7.id).state, 'failed')
  assert.equal(q.get(job7.id).error, 'connection_changed')
  assert.deepEqual(
    q.unknown(job7.id),
    ['unknown-call-r8-7'],
    'P4R8-7: preflight rejection MUST restore unknown-outcome warnings instead of discarding them',
  )
  assert.equal(
    q.get(job7.id).inputs.selectionId,
    origSel7Id,
    'P4R8-7: preflight rejection MUST restore previous selection',
  )
  assert.equal(
    q.get(job7.id).inputs.cleanRestartAfterVersion,
    undefined,
    'P4R8-7: preflight rejection MUST NOT leave cleanRestartAfterVersion committed',
  )
  assert.equal(
    q.selections(job7.id).length,
    1,
    'P4R8-7: unused replacement selection row must be rolled back cleanly',
  )

  // --- P4R8-9: Property validation error ("Property check may contain only text values.") MUST NOT activate or cache prompt-only fallback ---
  resetTransportCapabilityCaches()
  const propTextErr = JSON.stringify({ error: { message: 'Property check may contain only text values.' } })
  assert.equal(
    classifyHttp4xxError(propTextErr),
    null,
    'P4R8-9: property validation error without structured-output mechanism MUST NOT classify as structured_output',
  )
  assert.equal(
    classifyHttp4xxError(JSON.stringify({ error: { param: 'response_format', message: 'Property check may contain only text values.' } })),
    null,
    'P4R8-9: property validation error MUST NOT classify as structured_output even with param: response_format',
  )
  assert.equal(
    classifyHttp4xxError(JSON.stringify({ error: { param: 'response_format', message: "Only 'text' and 'json_object' are supported" } })),
    'structured_output',
    'P4R8-9: genuine mode-list refusal with param: response_format must still classify as structured_output',
  )

  let propValHits = 0
  let propValPromptOnly = false
  const propValUrl = await startHttpServer(t, (_req, res, bodyText) => {
    propValHits += 1
    const parsed = JSON.parse(bodyText) as { response_format?: unknown }
    if (!parsed.response_format) propValPromptOnly = true
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(propTextErr)
  })
  const propValCfg: ModelConfig = {
    providerId: 'openai-compatible',
    id: 'prop-val-model',
    baseUrl: `${propValUrl}/v1`,
    contextTokens: 32_768,
    maxTokens: 4096,
  }
  await assert.rejects(() => probe(propValCfg), /incompatible_schema/)
  await assert.rejects(() => probe(propValCfg), /incompatible_schema/)
  assert.equal(propValHits, 2, 'P4R8-9: two probes must issue 1 native request each with ZERO prompt-only retries')
  assert.equal(propValPromptOnly, false, 'P4R8-9: capability cache MUST NOT be poisoned into prompt-only mode')

  // --- P4R8-10: Explicit Ollama refusal with tagged model identifier followed by terminal punctuation ("custom:latest.") MUST trigger fallback ---
  resetTransportCapabilityCaches()
  assert.equal(
    isExplicitOllamaStructuredUnsupported(
      JSON.stringify({ error: 'format parameter is not supported for custom:latest' }),
      'custom:latest',
    ),
    true,
    'P4R8-10: unpunctuated Ollama refusal for custom:latest must be accepted',
  )
  assert.equal(
    isExplicitOllamaStructuredUnsupported(
      JSON.stringify({ error: 'format parameter is not supported for custom:latest.' }),
      'custom:latest',
    ),
    true,
    'P4R8-10: punctuated Ollama refusal for custom:latest. MUST be accepted',
  )

  let ollamaTagHits = 0
  const ollamaTagUrl = await startHttpServer(t, (_req, res, bodyText) => {
    ollamaTagHits += 1
    const parsed = JSON.parse(bodyText) as {
      format?: unknown
      messages?: Array<{ role: string; content: string }>
    }
    if (parsed.format !== undefined) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'format parameter is not supported for custom:latest.' }))
      return
    }
    const sys = parsed.messages?.find((m) => m.role === 'system')?.content ?? ''
    const checkVal = sys.match(/"enum":\["([0-9a-f]+)"\]/)?.[1] ?? ''
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        model: 'custom:latest',
        done: true,
        done_reason: 'stop',
        prompt_eval_count: 18,
        eval_count: 9,
        message: { role: 'assistant', content: JSON.stringify({ title: 'Atlante', check: checkVal }) },
      }),
    )
  })
  await probe({
    providerId: 'ollama',
    id: 'custom:latest',
    baseUrl: ollamaTagUrl,
    contextTokens: 32_768,
    maxTokens: 4096,
  })
  assert.equal(
    ollamaTagHits,
    2,
    'P4R8-10: Ollama probe receiving "format parameter is not supported for custom:latest." MUST succeed via prompt-only fallback',
  )
})
