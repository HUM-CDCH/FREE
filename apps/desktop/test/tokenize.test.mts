import assert from 'node:assert/strict'
import { test } from 'node:test'
import { complete, resetTransportCapabilityCaches, tokenize } from '../src/transport.ts'

const config = {
  id: 'template-test', providerId: 'vllm' as const, contextTokens: 32768, maxTokens: 4096,
  baseUrl: 'https://server.invalid/prefix/v1', apiKey: 'synthetic-only-test-key',
}
const request = {
  stage: 'document', probe: true, system: 'Extract', user: 'Città — 本', max_tokens: 256,
  schema: { type: 'object', properties: { x: { type: 'integer', 'x-free-type': 'field' } },
    required: ['x'], additionalProperties: false },
}
const signal = new AbortController().signal

test('only an unavailable vLLM probe can decline exact counting', async t => {
  let response = new Response('', { status: 404 })
  const fetch = t.mock.method(globalThis, 'fetch', async () => response)
  await assert.rejects(tokenize({ ...config, providerId: 'openai-compatible' }, request, signal), /invalid_budget/)
  await assert.rejects(tokenize({ ...config, verifyBeforeDispatchSync() { throw Error('connection_changed') } },
    request, signal), /connection_changed/)
  assert.equal(fetch.mock.callCount(), 0)
  for (const status of [404, 405, 501]) {
    response = new Response('', { status })
    assert.equal(await tokenize(config, request, signal), null)
    await assert.rejects(tokenize(config, { ...request, probe: false }, signal), /invalid_budget|provider_unavailable/)
  }
  response = new Response('', { status: 401 })
  await assert.rejects(tokenize(config, request, signal), /credential_rejected/)
  response = Response.json({ count: 2, max_model_len: 4096 })
  assert.equal(await tokenize(config, request, signal), null)
  for (const bad of [{ count: 0 }, { count: 0.1 }, { max_model_len: null }, { tokens: [1] }, { tokens: [true, 2] }]) {
    response = Response.json({ count: 2, max_model_len: 4096, tokens: [1, 2], ...bad })
    await assert.rejects(tokenize(config, request, signal), /invalid_budget/)
  }
})

test('vLLM uses the same scoped prompt-only template for counting and for completion', async t => {
  resetTransportCapabilityCaches()
  t.after(resetTransportCapabilityCaches)
  const bodies: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, 'error')
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + config.apiKey)
    const body = JSON.parse(String(init.body))
    bodies.push(body)
    if (url === 'https://server.invalid/prefix/tokenize') {
      return Response.json({ count: 2, max_model_len: 4096, tokens: [1, 2], extra: 'ignored' })
    }
    assert.equal(url, config.baseUrl + '/chat/completions')
    if (body.response_format) return Response.json({ error: { message: 'response_format is not supported' } }, { status: 400 })
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"x":1}' } }],
      usage: { prompt_tokens: 2, completion_tokens: 4 } })
  })
  await complete(config, request, signal)
  const probe = await tokenize(config, request, signal)
  assert.equal(bodies.length, 3)
  assert.deepEqual(bodies[2].messages, bodies[1].messages)
  assert.match(JSON.stringify(bodies[2].messages), /Return ONLY/)
  assert.doesNotMatch(JSON.stringify(bodies[2].messages), /x-free-type/)
  assert.deepEqual(bodies[2].chat_template_kwargs, bodies[1].chat_template_kwargs)
  assert.equal(bodies[2].add_generation_prompt, true)
  assert.match(probe!.fingerprint!, /^[a-f0-9]{64}$/)
  assert.deepEqual(Object.keys(probe!).sort(), ['context', 'count', 'fingerprint'])
  assert.deepEqual(await tokenize(config, { ...request, probe: false }, signal), { count: 2, context: 4096 })
})
