import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { PreviewRound } from '../src/field-preview.ts'
import { complete, resetTransportCapabilityCaches } from '../src/transport.ts'

const key = 'synthetic-echo-test'
const config = {
  providerId: 'openai-compatible' as const, id: 'testing', baseUrl: 'http://127.0.0.1:8081/v1',
  apiKey: key, contextTokens: 32768, maxTokens: 8192,
}
const request = {
  stage: 'entry', system: 'Extract', user: 'Source', max_tokens: 100,
  schema: { type: 'object', additionalProperties: false, required: ['title'],
    properties: { title: { type: 'string', 'x-free-type': 'string' } } },
}
const pieces = ['{"title":"É', 'té"}']
const expected = { text: pieces.join(''), inputTokens: 100, outputTokens: 12 }
const usage = { prompt_tokens: 100, completion_tokens: 12 }
const chunk = (content: string) => ({ choices: [{ index: 0, delta: { content } }] })
const stop = { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }
const done = { choices: [], usage }
function response(events: unknown[], type = 'text/event-stream') {
  const text = events.map(e => type === 'text/event-stream' ? 'data: ' + JSON.stringify(e) + '\r\n\r\n' : JSON.stringify(e) + '\n').join('')
  return new Response(new ReadableStream({
    start(c) {
      // Split even in the middle of UTF-8 accents, field names and SSE framing.
      for (const byte of Buffer.from(text)) c.enqueue(Uint8Array.of(byte))
      c.close()
    },
  }), { headers: { 'content-type': type } })
}
function mock(t: TestContext, send: () => Response) {
  resetTransportCapabilityCaches()
  const seen: any[] = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    seen.push({ url, ...JSON.parse(init.body) })
    return send()
  })
  return seen
}

test('streamed OpenAI messages preserve exact text and usage and skip reasoning', async t => {
  const seen = mock(t, () => response([
    { choices: [{ delta: { reasoning_content: 'hidden' } }] }, ...pieces.map(chunk), stop, done,
  ]))
  const text: string[] = []
  const reply = await complete(config, { ...request, onFieldText: part => text.push(part) })
  assert.deepEqual(reply, expected)
  assert.deepEqual(text, pieces)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].stream, true)
  assert.deepEqual(seen[0].stream_options, { include_usage: true })
  assert.equal(seen[0].response_format.type, 'json_schema')
})

test('Ollama NDJSON and anonymous KV hits retain counts', async t => {
  const seen = mock(t, () => response([
    ...pieces.map(content => ({ done: false, message: { content } })),
    { done: true, done_reason: 'stop', message: { content: '' }, prompt_eval_count: 0, eval_count: 12 },
  ], 'application/x-ndjson'))
  const text: string[] = []
  const result = await complete({ ...config, providerId: 'ollama', id: 'model:7b', apiKey: undefined },
    { ...request, onFieldText: s => text.push(s) })
  assert.deepEqual(result, { ...expected, inputTokens: 1 })
  assert.equal(seen[0].stream, true)
  assert.deepEqual(text, pieces)
})

test('Google shares only non-thought candidate text and uses the streamed endpoint', async t => {
  const seen = mock(t, () => response([
    { candidates: [{ content: { parts: [{ text: 'hidden', thought: true }, { text: pieces[0] }] } }] },
    { candidates: [{ content: { parts: [{ text: pieces[1] }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 12 } },
  ]))
  const text: string[] = []
  const result = await complete({ ...config, providerId: 'google', id: 'gemini-test',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta' }, { ...request, onFieldText: s => text.push(s) })
  assert.deepEqual(result, expected)
  assert.deepEqual(text, pieces)
  assert.ok(seen[0].url.endsWith('gemini-test:streamGenerateContent?alt=sse'))
})

test('Anthropic streams only structured reply input and adds cache usage', async t => {
  const seen = mock(t, () => response([
    { type: 'message_start', message: { usage: { input_tokens: 98, cache_read_input_tokens: 2 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'structured_reply', input: {} } },
    ...pieces.map(partial_json => ({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json } })),
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 12 } },
    { type: 'message_stop' },
  ]))
  const text: string[] = []
  const reply = await complete({ ...config, providerId: 'anthropic', id: 'claude-test',
    baseUrl: 'https://api.anthropic.com/v1' }, { ...request, onFieldText: part => text.push(part) })
  assert.deepEqual(reply, expected)
  assert.deepEqual(text, pieces)
  assert.equal(seen[0].stream, true)
})

test('partial, malformed, multiple, tool, echoed or unmetered streams never replay an uncertain request', async t => {
  const bad = [
    [...pieces.map(chunk), done],
    [...pieces.map(chunk), stop],
    [chunk('{"title":"synthetic-'), chunk('echo-test"}'), stop, done],
    [{ choices: [{ delta: {} }, { delta: {} }] }, stop, done],
    [{ choices: [{ delta: { tool_calls: [{}] } }] }, ...pieces.map(chunk), stop, done],
    [...pieces.map(chunk), stop, chunk(' '), done],
    [...pieces.map(chunk), stop, { choices: [], usage: { ...usage, completion_tokens: 500 } }],
    [chunk('{"title":"abc'), { error: 'failed' }],
  ]
  let i = 0
  const seen = mock(t, () => response(bad[i]))
  for (; i < bad.length; i++) {
    await assert.rejects(complete(config, { ...request, onFieldText() {} }))
    assert.equal(seen.length, i + 1)
  }
})

test('explicit stream refusal preserves schema and repeats verification, JSON replies and other stages work unchanged', async t => {
  let first = true, verifies = 0
  const seen = mock(t, () => {
    if (first) {
      first = false
      return Response.json({ error: { code: 'unsupported_parameter', param: 'stream_options' } }, { status: 400 })
    }
    return Response.json({ choices: [{ message: { content: expected.text }, finish_reason: 'stop' }], usage })
  })
  const req = { ...request, onFieldText: () => assert.fail('JSON body should not be replayed as a stream') }
  assert.deepEqual(await complete(config, req, undefined, undefined, () => { verifies++ }), expected)
  assert.equal(verifies, 2)
  assert.deepEqual(seen.map(r => r.stream), [true, undefined])
  assert.deepEqual(seen[0].response_format, seen[1].response_format)
  resetTransportCapabilityCaches()
  assert.deepEqual(await complete(config, { ...req, stage: 'grounding' }), expected)
  assert.equal(seen[2].stream, undefined)
  assert.deepEqual(await complete(config, req), expected)
  assert.equal(seen[3].stream, true)
})

test('parallel previews serialize projections and remove only the finished capture', async () => {
  let outstanding = 0
  const seen: string[] = []
  const round = new PreviewRound(() => true, async (id, delta) => {
    outstanding++
    assert.equal(outstanding, 1)
    await delay(5)
    seen.push(id)
    outstanding--
    return { values: { title: delta }, open: [['title']] }
  }, async () => false, () => {})
  const a = round.listen('one', 5)
  const b = round.listen('two', 6)
  a.onFieldText('first')
  b.onFieldText('second')
  await round.drain()
  assert.deepEqual(seen, ['one', 'two'])
  assert.deepEqual(round.fields.map(x => x.record), [5, 6])
  a.close()
  assert.deepEqual(round.fields.map(x => x.values.title), ['second'])
  b.close()
  assert.deepEqual(round.fields, [])
})

test('screen escaped content across chunks before any projection, including unfinished strings', async () => {
  const sent: string[] = []
  const round = new PreviewRound(() => true, async (_key, delta) => {
    sent.push(delta)
    return { values: {}, open: [] }
  }, async texts => texts.some(value => value.includes(key)), () => {})
  const call = round.listen('one', null)
  call.onFieldText('{"title":"synthetic-\\u0065')
  call.onFieldText('cho-test')
  await round.drain()
  assert.deepEqual(sent, [])
  assert.deepEqual(round.fields, [])
})

test('projection failure, secrets, oversized output and late replies cannot publish previews', async () => {
  let published = 0
  const blocked = Promise.withResolvers<void>()
  const round = new PreviewRound(() => true, async (id, delta) => {
    if (id === 'broken') throw Error('private')
    if (id === 'late') await blocked.promise
    return { values: { title: id === 'resolved' ? key : delta }, open: [] }
  }, async texts => texts.some(text => text.includes(key)), () => { published++ })
  for (const id of ['broken', 'resolved', 'large', 'input']) {
    const call = round.listen(id, 1)
    call.onFieldText(id === 'input' ? key : id === 'large' ? 'a'.repeat(300_000) : 'text')
  }
  const late = round.listen('late', 2)
  late.onFieldText('late')
  await delay(10)
  late.close()
  blocked.resolve()
  await round.drain()
  assert.equal(published, 0)
  assert.deepEqual(round.fields, [])
})
