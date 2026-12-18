import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { complete, resetTransportCapabilityCaches } from '../src/transport.ts'
import { readReviewChecks, verifiedReviewModels } from '../src/review-signals.ts'

const model = 'nvidia/Qwen3.8-27B-NVFP4'
const config = {
  id: model, providerId: 'vllm', baseUrl: 'http://127.0.0.1:1234/v1',
  contextTokens: 32768, maxTokens: 8192,
}
const request = {
  stage: 'record', system: 'Extract', user: 'Città', max_tokens: 128,
  schema: { type: 'object', properties: { title: { type: 'string' } },
    required: ['title'], additionalProperties: false },
}
const text = JSON.stringify({ title: 'Città' })
const bytes = Buffer.from(text)
const valid = [
  { bytes: [...bytes.subarray(0, -3)], logprob: -0.02, top_logprobs: [{ token: 'never persist' }] },
  { bytes: [...bytes.subarray(-3)], logprob: -0.01 },
]

function response(content: unknown = valid, served = model) {
  return Response.json({
    model: served, usage: { prompt_tokens: 100, completion_tokens: 2 },
    choices: [{ finish_reason: 'stop', message: { content: text }, logprobs: { content } }],
  })
}

test('capture requires the served calibrated reading model and exact UTF-8 bytes', async t => {
  resetTransportCapabilityCaches()
  const payloads = []
  let reply = response()
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    payloads.push(JSON.parse(init.body))
    return reply
  })
  const captured = await complete(config, request)
  assert.equal(payloads[0].logprobs, true)
  assert.equal(payloads[0].top_logprobs, 5)
  assert.deepEqual(captured.reviewTokens, [[bytes.length - 3, -0.02], [3, -0.01]])
  assert.equal(JSON.stringify(captured).includes('never persist'), false)
  reply = response([{ bytes: valid[0].bytes }, valid[1]])
  assert.deepEqual((await complete(config, request)).reviewTokens, [[bytes.length - 3, null], [3, -0.01]])
  for (const candidate of [
    response(valid, 'different'), response(null), response([]), response([valid[0]]),
    response([{ bytes: [...bytes], logprob: 1 }]),
    response([{ bytes: [...bytes].reverse(), logprob: -1 }]),
  ]) {
    reply = candidate
    const ordinary = await complete(config, request)
    assert.equal(ordinary.text, text)
    assert.equal(ordinary.reviewTokens, undefined)
  }
  for (const [id, stage] of [[model, 'grounding'], ['other', 'entry'], [model + '-alias', 'record']]) {
    reply = response()
    const result = await complete({ ...config, id }, { ...request, stage })
    assert.equal(payloads.at(-1).logprobs, undefined)
    assert.equal(result.reviewTokens, undefined)
  }
})

test('explicit logprob rejection retries only that option, scoped to this credential', async t => {
  resetTransportCapabilityCaches()
  const payloads = []
  const keyed = { ...config, apiKey: randomUUID() }
  let refusal = { detail: [{ loc: ['body', 'logprobs'], type: 'extra_forbidden', input: { response_format: {} } }] }
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    const body = JSON.parse(init.body)
    payloads.push(body)
    return refusal && body.logprobs ? Response.json(refusal, { status: 422 }) : response()
  })
  let verified = 0
  const result = await complete(keyed, request, undefined, undefined, () => { verified++ })
  assert.equal(result.reviewTokens, undefined)
  assert.ok(verified >= 1)
  await complete(keyed, request)
  refusal = null
  assert.ok((await complete({ ...keyed, apiKey: randomUUID() }, request)).reviewTokens)
  assert.deepEqual(payloads.map(p => p.logprobs), [true, undefined, undefined, true])
  assert.ok(payloads.every(p => p.response_format.type === 'json_schema'))
  refusal = { detail: [{ loc: ['body', 'response_format', 'properties', 'logprobs'], type: 'extra_forbidden' }] }
  await assert.rejects(complete({ ...keyed, apiKey: randomUUID() }, request))
  assert.equal(payloads.length, 5)
})

test('unverified components and optional review failures cannot change the extraction', async () => {
  const calls = []
  const resolve = verifiedReviewModels({
    async verify(kind) { calls.push(kind); if (kind === 'embedding') throw Error('download_busy'); return { valid: false } },
    get local() { assert.fail('must never use unverified paths') },
  })
  const signal = new AbortController().signal
  assert.deepEqual(await resolve(['embedding', 'support'], signal), {})
  assert.deepEqual(calls, ['embedding', 'support'])
  const snapshot = { values: [], records: [], coverage: { processingComplete: true } }
  const lines = []
  const child = { stdin: { write(line) { lines.push(JSON.parse(line)) } }, stdout: { readableLength: 0 } }
  for (const output of [[], [Buffer.from('bad\n')], [Buffer.from('{"reviewChecks":{"other":{}}}\n')]]) {
    assert.equal(await readReviewChecks(snapshot, ['embedding', 'unexpected'], resolve,
      child, output[Symbol.iterator](), signal, () => assert.fail()), undefined)
  }
  assert.deepEqual(lines, Array(3).fill({ reviewModels: {} }))
  assert.deepEqual(calls, ['embedding', 'support', 'embedding', 'embedding', 'embedding'])
  assert.deepEqual(snapshot, { values: [], records: [], coverage: { processingComplete: true } })
})
