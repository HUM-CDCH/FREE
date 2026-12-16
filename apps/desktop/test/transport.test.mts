import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { Queue } from '../src/queue.ts'
import { probe } from '../src/probe.ts'
import { complete, listCodexModels } from '../src/transport.ts'
const key = randomUUID()
const request = {
  stage: 'record',
  system: 'Record',
  user: 'Atlante',
  schema: {
    type: 'object',
    properties: { title: { type: 'string', 'x-free-type': 'string' } },
    required: ['title'],
    additionalProperties: false,
  },
  max_tokens: 256,
}
const text = JSON.stringify({ title: 'Atlante' }),
  reply = { text, inputTokens: 107, outputTokens: 24 }
let seen = [],
  action
const server = createServer(async (req, res) => {
  let body = ''
  for await (const c of req) body += c
  const payload = JSON.parse(body)
  seen.push([req.url, req.headers.authorization, payload])
  const send = (status, value, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers })
    res.end(JSON.stringify(value))
  }
  if (action === 'wait') return
  if (action === 'redirect') return send(307, {}, { location: '/leak' })
  if (typeof action === 'number') return send(action, { error: { message: key } })
  const check = payload.response_format.json_schema.schema.properties.check?.enum?.[0]
  const answer = {
    model: 'requested',
    choices: [
      { message: { role: 'assistant', content: JSON.stringify({ title: 'Atlante', check }) }, finish_reason: 'stop' },
    ],
    usage: { prompt_tokens: 107, completion_tokens: 24 },
  }
  if (action === 'echo') {
    const secret = JSON.stringify(req.headers.authorization.slice('Bearer '.length)).replace('opaque', '\\u006fpaque')
    answer.choices[0].message.content = '{"title":[' + secret + '],"title":"Atlante"}'
  }
  if (action === 'static') answer.choices[0].message.content = text
  if (action === 'duplicate')
    answer.choices[0].message.content = '{"title":"Wrong",' + answer.choices[0].message.content.slice(1)
  if (action === 'wrong') answer.model = 'other'
  if (action === 'action') answer.choices[0].message.tool_calls = [{ type: 'function' }]
  if (action === 'cut') answer.choices[0].finish_reason = 'length'
  if (action === 'budget') answer.usage.completion_tokens = 9000
  if (action === 'bad') answer.choices[0].message.content = 'not-json'
  if (action === 'extra') answer.choices[0].message.content = JSON.stringify({ title: 'Atlante', unknown: 'no' })
  if (action === 'key') answer.choices[0].message.content = JSON.stringify({ title: key })
  send(200, answer)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
after(() => {
  server.closeAllConnections()
  server.close()
})
const config = {
  providerId: 'openai-compatible',
  id: 'requested',
  baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
  contextTokens: 32768,
  maxTokens: 8192,
  apiKey: key,
}
test('single request, mandatory format, no discovery, hidden annotations', async () => {
  assert.deepEqual(await complete(config, request), reply)
  assert.equal(seen.length, 1)
  const [path, auth, body] = seen.pop()
  assert.equal(path, '/v1/chat/completions')
  assert.ok(auth === 'Bearer ' + key)
  assert.equal(body.model, config.id)
  assert.equal(body.response_format.json_schema.strict, true)
  assert.equal(body.response_format.type, 'json_schema')
  assert.ok(!JSON.stringify(body).includes(key))
  assert.ok(!JSON.stringify(body).includes('x-free-'))
})
test('a provider cannot echo an escaped key in a shadowed field of the persisted reply', async () => {
  action = 'echo'
  try {
    await assert.rejects(complete({ ...config, apiKey: 'opaque"\\credential' }, request), /incompatible_schema/)
    assert.equal(seen.length, 1)
  } finally {
    action = undefined
    seen = []
  }
})
test('probe plus unkeyed server', async () => {
  await probe({ ...config, apiKey: undefined })
  assert.equal(seen.length, 1)
  const [, auth, body] = seen.pop()
  assert.equal(auth, undefined)
  assert.equal(body.messages[1].content, 'Title: Atlante')
  const schema = body.response_format.json_schema.schema
  const [check] = schema.properties.check.enum
  assert.match(check, /^[a-f0-9]{32}$/)
  assert(!JSON.stringify(body.messages).includes(check))
  assert(!JSON.stringify(schema).includes('Atlante'))
  await probe(config)
  assert.notEqual(seen.pop()[2].response_format.json_schema.schema.properties.check.enum[0], check)
})
for (const [act, msg] of [
  [401, 'credential_rejected'],
  [403, 'credential_rejected'],
  [404, 'model_not_found'],
  [422, 'incompatible_schema'],
  [429, 'provider_unavailable'],
  [500, 'provider_unavailable'],
  ['static', 'incompatible_schema'],
  ['duplicate', 'incompatible_schema'],
  ['wrong', 'model_not_found'],
  ['action', 'incompatible_schema'],
  ['budget', 'incompatible_schema'],
  ['cut', 'incompatible_schema'],
  ['bad', 'incompatible_schema'],
  ['extra', 'incompatible_schema'],
  ['redirect', null],
  ['key', null],
  ['wait', 'cancelled'],
]) {
  test('HTTP ' + act, async () => {
    action = act
    seen = []
    await assert.rejects(
      act === 'key' ? complete(config, request) : probe(config, AbortSignal.timeout(act === 'wait' ? 300 : 4000)),
      (e) => (!msg || e.message === msg) && !e.message.includes(key),
    )
    assert.equal(seen.length, 1)
  })
}
test('Both API transports use a closed wire schema while keeping the exact tuple instructions and literal field names', async (t) => {
  const tuple = {
    type: 'array',
    prefixItems: [{ type: 'string', enum: ['label1', 'label2'] }, { type: ['string', 'null'] }],
    items: false,
    minItems: 1,
    maxItems: 2,
  }
  const properties = {
    places: { type: 'array', items: tuple },
    type: { enum: ['choice', null] },
    'x-free-hidden': { type: 'string', const: 'rows' },
    'x-free-type': { type: 'string', 'x-free-type': 'string' },
  }
  const schema = { type: 'object', properties, required: Object.keys(properties), additionalProperties: false }
  const original = structuredClone(schema)
  let sent
  const output = JSON.stringify({
    places: [['label1', 'ref']],
    type: 'choice',
    'x-free-hidden': 'rows',
    'x-free-type': 'title',
  })
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    sent = { url, body: JSON.parse(options.body), auth: options.headers.Authorization, redirect: options.redirect }
    return Response.json({
      model: config.id,
      choices: [{ message: { content: output }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 110, completion_tokens: 45 },
    })
  })
  const openai = { ...config, providerId: 'openai', baseUrl: 'https://api.openai.com/v1' }
  await assert.rejects(complete(openai, { ...request, schema: { ...schema, required: [] } }), /incompatible_schema/)
  assert.equal(sent, undefined)
  assert.equal((await complete(openai, { ...request, schema })).text, output)
  assert.deepEqual(schema, original)
  assert.equal(sent.url, 'https://api.openai.com/v1/chat/completions')
  assert(sent.auth === 'Bearer ' + key)
  assert.equal(sent.redirect, 'error')
  assert.equal(sent.body.store, false)
  assert.equal(sent.body.max_completion_tokens, 256)
  assert.equal(sent.body.max_tokens, undefined)
  assert(!JSON.stringify(sent.body).includes(key))
  const p = sent.body.response_format.json_schema.schema.properties
  assert.deepEqual(p.places.items, { type: 'array', items: { type: ['string', 'null'] }, minItems: 1, maxItems: 2 })
  assert.deepEqual(p.type, { enum: ['choice', null], type: ['string', 'null'] })
  assert.deepEqual(p['x-free-type'], { type: 'string' })
  assert.deepEqual(p['x-free-hidden'], { type: 'string', enum: ['rows'] })
  assert(sent.body.messages[0].content.includes(JSON.stringify(tuple)))
  await complete(config, { ...request, schema })
  assert.deepEqual(sent.body.response_format.json_schema.schema.properties, p)
  assert(sent.body.messages[0].content.includes(JSON.stringify(tuple)))
})
test('a provider response alone cannot confirm a successful probe', async (t) => {
  action = null
  const previous = Queue.prototype.latest
  let saved
  t.mock.method(Queue.prototype, 'latest', function (...args) {
    const packet = previous.apply(this, args)
    if (packet) {
      saved = structuredClone(packet)
      packet.snapshot.records = []
    }
    return packet
  })
  await assert.rejects(probe(config), /save_failed/)
  assert.deepEqual(saved.snapshot.records, [{ title: 'Atlante' }])
  assert.equal(saved.snapshot.values[0].grounding, 'ungrounded')
  const check = seen.at(-1)[2].response_format.json_schema.schema.properties.check.enum[0]
  for (const token of [key, check, config.baseUrl]) assert(!JSON.stringify(saved).includes(token))
})
test('invalid targets fail before any request', async () => {
  seen = []
  for (const change of [
    { providerId: 'openai' },
    { providerId: 'unexpected' },
    { providerId: 'codex-cli' },
    { id: 'model#1' },
    { baseUrl: config.baseUrl + '?token=forbidden' },
    { baseUrl: config.baseUrl + '/chat/completions' },
    { apiKey: 'A b' },
  ])
    await assert.rejects(probe({ ...config, ...change }), /invalid_connection/)
  assert.equal(seen.length, 0)
})
process.env.OPENAI_API_KEY = process.env.FREE_EXAMPLE_PASSWORD = key
process.env.KEI_EXTRACT_URL = 'https://example.invalid'
const cli = { ...config, providerId: 'codex-cli', apiKey: undefined, baseUrl: 'codex://local' }
for (const mode of [
  'ok',
  'logged-out',
  'wrong',
  'other-turn',
  'reroute',
  'action',
  'unexpected',
  'compact',
  'mcp',
  'wrong-host',
  'wait',
]) {
  test('CLI ' + mode, async () => {
    const call = complete(cli, request, AbortSignal.timeout(mode === 'wait' ? 350 : 9000), [
      process.execPath,
      fileURLToPath(new URL('./transport-fixture.mjs', import.meta.url)),
      mode,
    ])
    if (mode === 'ok') assert.deepEqual(await call, reply)
    else
      await assert.rejects(
        call,
        (err) => !err.message.includes(key) && (mode !== 'wait' || err.message === 'cancelled'),
      )
  })
}

const fixtureExe = (mode: string) => [
  process.execPath,
  fileURLToPath(new URL('./transport-fixture.mjs', import.meta.url)),
  mode,
]

test('listCodexModels paginates, filters hidden/effort/invalid IDs, deduplicates, and ignores benign notifications', async () => {
  const result = await listCodexModels(AbortSignal.timeout(9000), fixtureExe('catalog-paginated'))
  assert.deepEqual(result, {
    status: 'ready',
    models: [
      { id: 'gpt-5.4', label: 'GPT-5.4', isDefault: true },
      { id: 'o4-mini', label: 'O4 Mini', isDefault: false },
      { id: 'codex-plain', label: 'codex-plain', isDefault: false },
    ],
  })
  for (const rejected of ['.dot-model', ':colon-model', '-dash-model', 'bad/slash', 'bad space']) {
    assert.equal(result.models.some((m) => m.id === rejected), false)
  }
})

test('listCodexModels handles empty catalog', async () => {
  assert.deepEqual(await listCodexModels(AbortSignal.timeout(9000), fixtureExe('catalog-empty')), {
    status: 'ready',
    models: [],
  })
})

test('listCodexModels classifies missing binary ENOENT as not_installed', async () => {
  assert.deepEqual(
    await listCodexModels(AbortSignal.timeout(9000), ['nonexistent-codex-binary-' + randomUUID()]),
    { status: 'not_installed', models: [] },
  )
})

for (const mode of ['unauth', 'non-chatgpt', 'unauth-error', 'account-error', 'catalog-unauth-midstream']) {
  test('listCodexModels classifies ' + mode + ' as unauthenticated', async () => {
    assert.deepEqual(await listCodexModels(AbortSignal.timeout(9000), fixtureExe(mode)), {
      status: 'unauthenticated',
      models: [],
    })
  })
}

for (const mode of [
  'cursor-loop',
  'page-limit',
  'catalog-malformed',
  'catalog-server-request',
  'catalog-bad-data',
  'catalog-eof',
]) {
  test('listCodexModels classifies ' + mode + ' as error', async () => {
    assert.deepEqual(await listCodexModels(AbortSignal.timeout(9000), fixtureExe(mode)), {
      status: 'error',
      models: [],
    })
  })
}

test('listCodexModels returns error when only internal timeout expires', async (t) => {
  const realTimeout = AbortSignal.timeout.bind(AbortSignal)
  t.mock.method(AbortSignal, 'timeout', () => realTimeout(80))
  assert.deepEqual(await listCodexModels(undefined, fixtureExe('wait')), {
    status: 'error',
    models: [],
  })
})

test('listCodexModels rejects with cancelled when caller AbortSignal is aborted', async () => {
  await assert.rejects(
    listCodexModels(AbortSignal.abort(), fixtureExe('catalog-paginated')),
    (err: Error) => err.message === 'cancelled',
  )
  await assert.rejects(
    listCodexModels(AbortSignal.timeout(150), fixtureExe('wait')),
    (err: Error) => err.message === 'cancelled',
  )
})
