import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import type { ModelConfig } from '../src/connections.ts'
import { complete, isUnbilledFailure, tokenize, type Request } from '../src/transport.ts'

const article = {
  type: 'object', additionalProperties: false, required: ['n'],
  properties: { n: { type: ['number', 'null'] } },
}
function envelope(catalog = false) {
  const properties = {
    data: catalog ? {
      type: 'object', additionalProperties: false, required: ['records'],
      properties: { records: { type: 'array', items: article } },
    } : article,
    refs: { type: 'array', items: { type: 'array', items: { type: ['string', 'integer'] }, minItems: 2, maxItems: 4 } },
    more: { type: 'boolean' }, cursor: { type: ['string', 'null'] },
    ...(catalog ? { continues_prev: { type: 'boolean' } } : {}),
  }
  return { 'x-free-hidden': true, type: 'object', additionalProperties: false, required: Object.keys(properties), properties }
}
const page: Request = {
  stage: 'vision:extract', system: 'Read numbers', user: 'Page', max_tokens: 256, schema: envelope(),
  images: [{ mimeType: 'image/png', base64: Buffer.from('synthetic image').toString('base64') }],
}
const answer = '{"data":{"n":12},"refs":[],"more":false,"cursor":null}'
const invalid = (error: unknown) => error instanceof Error && error.message === 'incompatible_schema' && !isUnbilledFailure(error)

function http(t: TestContext, providerId: 'anthropic' | 'google') {
  const baseUrl = providerId === 'anthropic' ? 'https://api.anthropic.com/v1' : 'https://generativelanguage.googleapis.com/v1beta'
  const config: ModelConfig = { providerId, baseUrl, id: 'requested', apiKey: randomUUID(), contextTokens: 32_768, maxTokens: 1024 }
  let body: Record<string, unknown>
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    assert.equal(init.redirect, 'error')
    return Response.json(body)
  })
  return (usage: Record<string, unknown>, text = answer, changes: Partial<Request> = {}, cut = false) => {
    body = providerId === 'anthropic'
      ? { usage, content: [{ type: 'text', text }], stop_reason: cut ? 'max_tokens' : 'end_turn' }
      : { usageMetadata: usage, candidates: [{ content: { parts: [{ text }] }, finishReason: cut ? 'MAX_TOKENS' : 'STOP' }] }
    return complete(config, { ...page, ...changes })
  }
}

test('Google includes thoughts in the output reserve and verifies available component counts against the total', async t => {
  const send = http(t, 'google')
  const usage = { promptTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 500, totalTokenCount: 650 }
  for (const cut of [false, true]) {
    await assert.rejects(send(usage, answer, {}, cut), invalid)
    const result = await send(usage, answer, { max_tokens: 550 }, cut)
    assert.deepEqual(result, { text: answer, inputTokens: 100, outputTokens: 550, ...(cut ? { finish: 'length' } : {}) })
  }
  assert.equal((await send({ promptTokenCount: 100, totalTokenCount: 170 })).outputTokens, 70)
  assert.equal((await send({ promptTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 20 })).outputTokens, 70)
  const small = { ...usage, thoughtsTokenCount: 20, totalTokenCount: 170 }
  for (const patch of [
    { totalTokenCount: 150 }, { totalTokenCount: 171 }, { totalTokenCount: '170' }, { totalTokenCount: null },
    { thoughtsTokenCount: -1 }, { thoughtsTokenCount: '20' }, { thoughtsTokenCount: 20.5 },
    { candidatesTokenCount: -1 }, { candidatesTokenCount: null }, { candidatesTokenCount: Number.MAX_SAFE_INTEGER + 1 },
    { promptTokenCount: -1 }, { cachedContentTokenCount: -1 }, { cachedContentTokenCount: 101 },
    { toolUsePromptTokenCount: -1 },
  ]) await assert.rejects(send({ ...small, ...patch }), invalid)
  await assert.rejects(send({ promptTokenCount: 100, totalTokenCount: 99 }), invalid)
  await assert.rejects(send({ promptTokenCount: 100, totalTokenCount: 101, thoughtsTokenCount: 2 }), invalid)
  await assert.rejects(send({ promptTokenCount: 100, thoughtsTokenCount: 20 }), invalid)
})

test('Anthropic validates cache reads and creation before summing and charging the prompt', async t => {
  const send = http(t, 'anthropic')
  const usage = { input_tokens: 90, cache_creation_input_tokens: 6, cache_read_input_tokens: 4, output_tokens: 25 }
  assert.deepEqual(await send(usage), { text: answer, inputTokens: 100, outputTokens: 25 })
  for (const key of Object.keys(usage)) {
    for (const value of [-1, 0.5, '1', null, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(send({ ...usage, [key]: value }), invalid)
    }
  }
  await assert.rejects(send({ ...usage, cache_creation_input_tokens: -1 }, answer, {}, true), invalid)
  await assert.rejects(send({ ...usage, input_tokens: 32_512 }), invalid)
  await assert.rejects(send({ ...usage, total_tokens: 124 }), invalid)
  await assert.rejects(send({ ...usage, input_tokens: 0.5, cache_creation_input_tokens: 0.5 }), invalid)
})

test('PDF metadata can be omitted from valid envelopes without changing the decoding schema or text readers', async t => {
  const send = http(t, 'google')
  const usage = { promptTokenCount: 100, candidatesTokenCount: 30 }
  for (const catalog of [false, true]) {
    const schema = envelope(catalog)
    const source = structuredClone(schema)
    const data = catalog ? { records: [{ n: 12 }] } : { n: 12 }
    for (const metadata of [{}, { refs: null, more: null }, { cursor: 'p1', refs: [] }]) {
      const text = JSON.stringify({ data, ...metadata })
      assert.equal((await send(usage, text, { schema })).text, text)
    }
    assert.deepEqual(schema, source)
    for (const invalidData of [null, [], { unexpected: 12 }, { n: 'twelve' }]) {
      await assert.rejects(send(usage, JSON.stringify({ data: invalidData }), { schema }), invalid)
    }
    for (const metadata of [{ refs: {} }, { more: 1 }, { cursor: false }, { continues_prev: null }, { unknown: true }]) {
      await assert.rejects(send(usage, JSON.stringify({ data, ...metadata }), { schema }), invalid)
    }
    await assert.rejects(send(usage, '{}', { schema }), invalid)
    await assert.rejects(send(usage, JSON.stringify({ data }), { stage: 'record', images: undefined, schema }), invalid)
  }
  await assert.rejects(send(usage, '{"data":{"n":12},"more":true}', { stage: 'vision:verification' }), invalid)
  await assert.rejects(send(usage, '{"data":{"n":12,"\\u006e":13}}'), invalid)
  const other = { type: 'object', required: ['refs'], additionalProperties: false, properties: { refs: { type: 'string' } } }
  await assert.rejects(send(usage, '{}', { schema: other }), invalid)
})

test('only page continuations can omit data fields, and Catalog accepts an empty list but no empty rows', async t => {
  const send = http(t, 'google')
  const usage = { promptTokenCount: 100, candidatesTokenCount: 30 }
  const catalog = { schema: envelope(true) }
  const empty = '{"data":{"records":[]}}'
  assert.equal((await send(usage, empty, catalog)).text, empty)
  await assert.rejects(send(usage, '{"data":{"records":[]},"more":true}', catalog), invalid)
  await assert.rejects(send(usage, '{"data":{"records":[{"n":null}]}}', catalog), invalid)
  await assert.rejects(send(usage, '{"data":{"records":[{}]},"more":true}', catalog), invalid)
  await assert.rejects(send(usage, '{"data":{}}'), invalid)
  assert.equal((await send(usage, '{"data":{}}', { stage: 'vision:continue' })).text, '{"data":{}}')
  const schema = envelope()
  const data = { ...article, required: ['n', 'm'], properties: { ...article.properties, m: { type: 'string' } } }
  const adapted = { schema: { ...schema, properties: { ...schema.properties, data } } }
  const partial = '{"data":{"n":12}}'
  await assert.rejects(send(usage, partial, adapted), invalid)
  assert.equal((await send(usage, partial, { ...adapted, stage: 'vision:continue' })).text, partial)
  assert.equal((await send(usage, '{"data":{"n":12},"more":true}', adapted)).text, '{"data":{"n":12},"more":true}')
})

test('page requests and vLLM tokenization refuse HTTP redirects without resubmitting the document', async t => {
  const redirects: (RequestRedirect | undefined)[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    redirects.push(init.redirect)
    return new Response(null, { status: 307, headers: { location: 'https://other.invalid/' } })
  })
  for (const [providerId, baseUrl] of [
    ['openai', 'https://api.openai.com/v1'], ['anthropic', 'https://api.anthropic.com/v1'],
    ['google', 'https://generativelanguage.googleapis.com/v1beta'], ['ollama', 'https://gateway.invalid'],
    ['openai-compatible', 'https://gateway.invalid/v1'], ['vllm', 'https://gateway.invalid/v1'],
  ] as const) {
    const config = { providerId, baseUrl, id: 'requested', apiKey: randomUUID(), contextTokens: 32_768, maxTokens: 1024 }
    await assert.rejects(complete(config, page), invalid)
    if (providerId === 'vllm') {
      await assert.rejects(tokenize(config, { ...page, probe: false }, new AbortController().signal), /invalid_budget/)
    }
  }
  assert.deepEqual(redirects, Array(7).fill('error'))
})

function claude(output: string, vision = false) {
  const config: ModelConfig = { providerId: 'claude-code', id: 'sonnet', baseUrl: 'claude://local', contextTokens: 32_768, maxTokens: 1024 }
  const request = vision ? page : { ...page, stage: 'record', images: undefined, schema: article }
  const result = {
    type: 'result', subtype: 'success', is_error: false, num_turns: 1, permission_denials: [], stop_reason: 'end_turn',
    usage: { input_tokens: 7, output_tokens: 12 }, modelUsage: { sonnet: {} },
    extra: [{ structured_output: {} }, '"structured_output": { }'],
  }
  const init = JSON.stringify({ type: 'system', subtype: 'init', model: 'sonnet', tools: [], mcp_servers: [] })
  const raw = JSON.stringify(result).slice(0, -1) + ', ' + output + ', "tail": {}}'
  const stdout = vision ? init + '\n' + raw : raw
  const script = `process.stdin.resume(); process.stdin.on('end', () => console.log(process.argv[1] === 'auth'
    ? JSON.stringify({ loggedIn: true, accountId: 'synthetic' }) : ${JSON.stringify(stdout)}))`
  return complete(config, request, undefined, undefined, undefined, [process.execPath, '-e', script, '--'])
}

test('Claude Code preserves original structured number tokens and rejects duplicate object members, including escaped keys', async () => {
  for (const token of ['0.1234567890123456789', '1e-500', '-0', '1.2500E+02']) {
    const output = '{"n": ' + token + '}'
    assert.equal((await claude('"structured_\\u006futput" : ' + output)).text, output)
    const text = '{"data":' + output + '}'
    assert.equal((await claude('"result":' + JSON.stringify(text), true)).text, text)
  }
  await assert.rejects(claude('"structured_output":{"n":1, "\\u006e":2}'), invalid)
  await assert.rejects(claude('"structured_output":{"n":1},"structured_output":{"n":2}'), invalid)
  await assert.rejects(claude('"result":' + JSON.stringify('{"data":{"n":1,"n":2}}'), true), invalid)
  await assert.rejects(claude('"result":"{}", "result":' + JSON.stringify(answer), true), invalid)
  await assert.rejects(claude('"structured_output":' + answer, true), invalid)
})
