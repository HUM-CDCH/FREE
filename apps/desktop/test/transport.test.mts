import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { probe, complete } from '../src/transport.ts'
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
  const answer = {
    model: 'requested',
    choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 107, completion_tokens: 24 },
  }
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
test('probe plus unkeyed server', async () => {
  await probe({ ...config, apiKey: undefined })
  assert.equal(seen.length, 1)
  const [, auth, body] = seen.pop()
  assert.equal(auth, undefined)
  assert.ok(JSON.stringify(body.messages).includes('Atlante'))
})
for (const [act, msg] of [
  [401, 'credential_rejected'],
  [403, 'credential_rejected'],
  [404, 'model_not_found'],
  [422, 'incompatible_schema'],
  [429, 'provider_unavailable'],
  [500, 'provider_unavailable'],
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
