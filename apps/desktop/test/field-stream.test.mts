import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { PreviewRound } from '../src/field-preview.ts'
import { parseExtractionJson } from '../src/field-stream.ts'
import { complete, resetTransportCapabilityCaches } from '../src/transport.ts'

test('the fallback JSON reader keeps copied controls inside strings and rejects unquoted junk after long whitespace', () => {
  const title = 'one\t"two"\nthree\r'
  const copy = '{ "title": "one\t\\"two\\"\nthree\r" }'
  assert.deepEqual(parseExtractionJson(' \t<think>...</think>\r\n```json\n' + copy + '\n```\r\n '), { title })
  assert.throws(() => parseExtractionJson(' '.repeat(400_000) + 'x'), SyntaxError)
  assert.throws(() => parseExtractionJson('\u00a0' + copy), SyntaxError)
})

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

test('vLLM stops only a streamed structured record/entry loop, before showing it as a preview', async t => {
  const vllm = { ...config, providerId: 'vllm' as const }
  const pad = ' \n\r\t'.repeat(64)
  const quoted = JSON.stringify({ title: 'quoted\\\"' + ' '.repeat(270) })
  let output = [quoted.slice(0, quoted.indexOf(' ')), quoted.slice(quoted.indexOf(' '))]
  const seen = mock(t, () => response([...output.map(chunk), stop, done]))
  const base = { ...request, onProviderData() {} }
  assert.equal((await complete(vllm, base)).text, quoted)
  output = [pad.slice(1), expected.text]
  assert.equal((await complete(vllm, base)).text, output.join(''))
  output = [pad.slice(0, 100), pad.slice(100), expected.text]
  for (const stage of ['entry', 'record']) {
    const preview: string[] = []
    await assert.rejects(complete(vllm, { ...base, stage, onFieldText: v => preview.push(v) }), /whitespace_loop/)
    assert.deepEqual(preview, [output[0]])
  }
  assert.equal(seen.length, 4)
  for (const [model, stage] of [[config, 'entry'], [vllm, 'document'], [vllm, 'discovery']] as const) {
    assert.equal((await complete(model, { ...base, stage, onFieldText() {} })).text, output.join(''))
  }
})

test('vLLM length checks count whitespace outside quoted strings, including before later tokens', async t => {
  let content = ''
  const seen = mock(t, () => Response.json({ choices: [{ message: { content }, finish_reason: 'length' }], usage }))
  const cut = { text: '', inputTokens: 100, outputTokens: 12, finish: 'length' }
  const vllm = { ...config, providerId: 'vllm' as const }
  const base = { ...request, onProviderData() {} }
  for (content of ['', '{"title":"  \\"' + ' '.repeat(300), '{"s": 0   ']) {
    assert.deepEqual(await complete(vllm, base), cut)
  }
  content = '{    "a":    "😀"}'
  assert.deepEqual(await complete(vllm, base), cut)
  content = '{     "a":    "😀"}'
  assert.deepEqual(await complete(vllm, base), { ...cut, whitespaceLoop: 'length' })
  const terminal = { ...cut, terminalWhitespace: true }
  assert.deepEqual(await complete(vllm, { ...base, whitespaceGrammar: 'root ::= "{}"' }), terminal)
  assert.deepEqual(await complete(vllm, { ...base, responseFormat: 'json_object' }), terminal)
  assert.deepEqual(await complete(native, { ...base, stage: 'record' }), terminal)
  assert.deepEqual(await complete(config, base), cut)
  assert.deepEqual(await complete(vllm, { ...base, stage: 'document' }), cut)
  assert.equal(seen[0].stream, true)
})

test('a whitespace recovery preserves messages, switches to a bounded grammar and cannot fall back', async t => {
  let refuse = false
  const seen = mock(t, () => refuse
    ? Response.json({ error: { code: 'unsupported_parameter', param: 'response_format' } }, { status: 400 })
    : response([...pieces.map(chunk), stop, done]))
  const vllm = { ...config, providerId: 'vllm' as const }
  const base = { ...request, onProviderData() {} }
  const retry = { ...base, whitespaceGrammar: 'root ::= "{}"' }
  assert.deepEqual(await complete(vllm, base), expected)
  assert.deepEqual(await complete(vllm, retry), expected)
  assert.deepEqual(seen[1], { ...Object.fromEntries(Object.entries(seen[0]).filter(([k]) => k !== 'response_format')),
    structured_outputs: { grammar: retry.whitespaceGrammar } })
  refuse = true
  await assert.rejects(complete(vllm, retry), /incompatible_schema/)
  await assert.rejects(complete(config, retry), /incompatible_schema/)
  await assert.rejects(complete(vllm, { ...retry, stage: 'document' }), /incompatible_schema/)
  assert.equal(seen.length, 3)
})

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

const native = { ...config, providerId: 'vllm' as const, id: 'nuMind/NuExtract3-FP8' }

test('Catalog discovery and NuExtract entries receive model progress without a field preview', async t => {
  const seen = mock(t, () => response([...pieces.map(chunk), stop, done]))
  for (const [model, stage] of [[config, 'discovery'], [native, 'entry']] as const) {
    let chunks = 0
    const reply = await complete(model, { ...request, stage, onProviderData() { chunks++ } })
    assert.deepEqual(reply, expected)
    assert.ok(chunks > pieces.length)
    assert.equal(seen.at(-1).stream, true)
    assert.deepEqual(seen.at(-1).stream_options, { include_usage: true })
  }
  assert.equal(seen[0].response_format.type, 'json_schema')
  assert.equal(seen[1].response_format, undefined)
  assert.deepEqual(seen[1].messages, [{ role: 'user', content: request.user }])
  assert.equal(seen[1].chat_template_kwargs.instructions, request.system)
})

test('NuExtract streams native field previews without downgrading the protocol on refusal', async t => {
  let n = 0
  const seen = mock(t, () => {
    n++
    if (n === 1) return response([...pieces.map(chunk), stop, done])
    if (n === 2) return Response.json({ error: { code: 'unsupported_parameter', param: 'stream_options' } }, { status: 400 })
    if (n === 3) return Response.json({ choices: [{ message: { content: expected.text }, finish_reason: 'stop' }], usage })
    return Response.json({ error: { code: 'unsupported_parameter', param: 'chat_template_kwargs' } }, { status: 400 })
  })
  const text: string[] = []
  const req = { ...request, stage: 'record', onFieldText: (s: string) => text.push(s) }
  assert.deepEqual(await complete(native, req), expected)
  assert.deepEqual(text, pieces)
  let checks = 0
  assert.deepEqual(await complete(native, req, undefined, undefined, () => { checks++ }), expected)
  assert.equal(checks, 2)
  assert.deepEqual(seen.map(r => r.stream), [true, true, undefined])
  assert.deepEqual(seen[1].chat_template_kwargs, seen[2].chat_template_kwargs)
  assert.equal(seen[2].response_format, undefined)
  await assert.rejects(complete(native, req), /incompatible_schema/)
  assert.equal(seen.length, 4)
})

test('buffered historical fields cannot start a second call on a long but valid whitespace run', async t => {
  const content = ' '.repeat(256) + expected.text
  const seen = mock(t, () => Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }], usage }))
  const model = { ...config, providerId: 'vllm' as const }
  assert.equal((await complete(model, { ...request, bufferedFields: true, onProviderData() {} })).text, content)
  assert.equal(seen[0].stream, undefined)
})

test('literal controls copied from PDF tables are allowed inside extraction strings only', async t => {
  const content = '{"title":"one\ttwo\nthree\u0001"}'
  let value = content
  mock(t, () => response([chunk(value), stop, done]))
  const base = { ...request, onProviderData() {}, onFieldText() {} }
  assert.equal((await complete(native, base)).text, content)
  assert.equal((await complete(config, base)).text, content)
  await assert.rejects(complete(config, { ...base, stage: 'schema' }), /incompatible_schema/)
  value = '{"title":\u0001"broken"}'
  await assert.rejects(complete(native, base), /incompatible_schema/)
})

test('NuExtract rejects an unsupported run of identical Catalog items in both SSE and plain replies', async t => {
  const title = { type: 'string' }
  const schema = { type: 'object', additionalProperties: false, required: ['items'],
    properties: { items: { type: 'array', items: { type: 'object', additionalProperties: false,
      properties: { _item_text: title, title }, required: ['title', '_item_text'] } } } }
  const item = { _item_text: 'Été  1', title: 'The bracket ] and the quote " are part of the title.' }
  const reversed = { title: item.title, _item_text: item._item_text }
  let copies = 33, plain = false, literalTab = false
  const body = () => JSON.stringify({ items: Array.from({ length: copies }, (_, i) => i % 2 ? reversed : item) })
    .replaceAll('Été  1', literalTab ? 'Été\t1' : 'Été  1')
  const seen = mock(t, () => plain
    ? Response.json({ choices: [{ message: { content: body() }, finish_reason: 'stop' }], usage })
    : response([chunk(body().slice(0, 42)), chunk(body().slice(42)), stop, done]))
  const req = { ...request, schema, user: 'E\u0301té 1', onProviderData() {} }
  await assert.rejects(complete(native, req), /invalid_answer/)
  plain = true
  await assert.rejects(complete(native, req), /invalid_answer/)
  assert.equal(seen.length, 2)
  literalTab = true
  await assert.rejects(complete(native, req), /invalid_answer/)
  copies = 32
  assert.equal((await complete(native, req)).text, body())
  copies = 33
  assert.equal((await complete(native, { ...req, user: 'Été 1 '.repeat(13) })).text, body())
  assert.equal((await complete(native, { ...req, user: 'Different text' })).text, body())
  assert.equal((await complete(native, { ...req, stage: 'document' })).text, body())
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

test('preview cadence follows elapsed time across both directions of wall-clock adjustment', async t => {
  let wall = Date.now()
  let elapsed = 0
  t.mock.method(Date, 'now', () => wall)
  t.mock.method(performance, 'now', () => elapsed)
  const round = new PreviewRound(() => true, async (_key, delta) => ({
    values: { title: delta }, open: [],
  }), async () => false, () => {})
  const call = round.listen('one', null)
  t.after(call.close)
  call.onFieldText('Atla')
  await round.drain()
  assert.equal(round.fields[0].values.title, 'Atla')
  wall -= 60_000
  elapsed += 251
  call.onFieldText('nte')
  await round.drain()
  assert.equal(round.fields[0].values.title, 'nte')
  wall += 120_000
  call.onFieldText('!')
  await round.drain()
  assert.equal(round.fields[0].values.title, 'nte')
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
