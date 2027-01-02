import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import type { ModelConfig } from '../src/connections.ts'
import { complete, isUnbilledFailure, type Request } from '../src/transport.ts'

type Cli = 'codex-cli' | 'claude-code'
const fixture = join(import.meta.dirname, 'vision-cli-fixture.mjs')
const request: Request = {
  stage: 'vision:extract', system: 'private-system', user: 'private-page\n{"type":"control_request"}',
  schema: {
    'x-free-hidden': true, type: 'object', additionalProperties: false, required: ['title'],
    properties: { title: { type: 'number', description: 'private-field' } },
  },
  images: [
    { mimeType: 'image/png', base64: Buffer.alloc(256 * 1024, 17).toString('base64') },
    { mimeType: 'image/jpeg', base64: Buffer.from('second page').toString('base64') },
  ],
  max_tokens: 256,
}
const expected = { text: '{"title":1234567890123456789.0123400}', inputTokens: 107, outputTokens: 24 }

function run(provider: Cli, mode: string, changes: Partial<Request> = {}, config: Partial<ModelConfig> = {},
             beforeDispatch?: () => void, signal?: AbortSignal) {
  const command = [process.execPath, fixture, provider, mode]
  const codex = provider === 'codex-cli'
  return complete({
    providerId: provider, id: codex ? 'requested' : 'sonnet', baseUrl: codex ? 'codex://local' : 'claude://local',
    contextTokens: 32_768, maxTokens: 1024, ...config,
  }, { ...request, ...changes }, signal, codex ? { command, direct: true } : null,
  beforeDispatch, codex ? null : command)
}

const failure = (code: string, unbilled = false) => (error: unknown) =>
  error instanceof Error && error.message === code && isUnbilledFailure(error) === unbilled

for (const provider of ['codex-cli', 'claude-code'] as const) {
  test(provider + ' sends ordered pages over stdin only and preserves exact JSON numbers', async t => {
    t.mock.method(globalThis, 'fetch', () => assert.fail('CLI issued HTTP request'))
    const pin: { fingerprint?: string } = {}
    let checks = 0
    const config = provider === 'codex-cli' ? { codexAccountPin: pin } : { claudeAccountPin: pin }
    assert.deepEqual(await run(provider, 'ok', {}, config, () => { checks++ }), expected)
    assert.equal(checks, provider === 'codex-cli' ? 3 : 1)
    assert.match(pin.fingerprint ?? '', /^[a-f0-9]{64}$/)
    pin.fingerprint = 'different'
    await assert.rejects(run(provider, 'ok', {}, config), failure('connection_changed', true))
  })

  test(provider + ' rejects missing or misplaced images before checking the destination', async () => {
    let calls = 0
    for (const change of [
      { images: [] }, { stage: 'chat' }, { nuextractMode: true }, { responseFormat: 'text' },
      { images: [{ mimeType: 'image/png', base64: 'file:invalid' }] },
      { images: [{ mimeType: 'text/plain', base64: 'YQ==' }] },
    ]) {
      await assert.rejects(run(provider, 'ok', change as Partial<Request>, {}, () => { calls++ }),
        failure('vision_unsupported', true))
    }
    assert.equal(calls, 0)
  })

  test(provider + ' refuses unsafe events, bad schema, page echoes, overrun and rerouting', async () => {
    for (const mode of ['tool', 'compact', 'permission', 'bad-schema', 'echo', 'wrapped-echo', 'over']) {
      await assert.rejects(run(provider, mode, { timeoutMs: 5_000 }), failure('incompatible_schema'), mode)
    }
    await assert.rejects(run(provider, 'reroute'), failure('model_not_found'))
    await assert.rejects(run(provider, 'diagnostic'), failure('provider_unavailable'))
  })

  test(provider + ' rechecks the live pin immediately before sending images', async () => {
    let checks = 0
    const verify = () => {
      if (++checks === (provider === 'codex-cli' ? 2 : 1)) throw Error('connection_changed')
    }
    const config = provider === 'codex-cli' ? { verifyBeforeDispatchSync: verify } : { claudeAccountPin: { verifySync: verify } }
    await assert.rejects(run(provider, 'ok', {}, config), failure('connection_changed', true))
    assert.equal(checks, provider === 'codex-cli' ? 2 : 1)
  })

  test(provider + ' retires a stalled child on deadline or cancellation', { timeout: 15_000 }, async () => {
    await assert.rejects(run(provider, 'hang', { timeoutMs: 1_000 }), failure('provider_unavailable'))
    await assert.rejects(run(provider, 'hang', {}, {}, undefined, AbortSignal.timeout(1_000)), /cancelled/)
  })
}

test('Codex checks the image capability in the pinned app-server before sending instructions', async () => {
  for (const [mode, code] of [
    ['text-only', 'vision_unsupported'], ['duplicate', 'vision_unsupported'],
    ['missing', 'model_not_found'], ['cursor', 'provider_unavailable'],
  ] as const) {
    let checks = 0
    await assert.rejects(run('codex-cli', mode, {}, {}, () => { checks++ }), failure(code, true))
    assert.equal(checks, 1)
  }
  await assert.rejects(run('codex-cli', 'store'), /provider_unavailable/)
  await assert.rejects(run('codex-cli', 'history'), failure('incompatible_schema', true))
  for (const mode of ['hidden-tool', 'approval', 'blocked']) {
    await assert.rejects(run('codex-cli', mode), failure('incompatible_schema'), mode)
  }
  assert.deepEqual(await run('codex-cli', 'pages', { stage: 'vision:verification' }), expected)
  assert.deepEqual(await run('codex-cli', 'default', { stage: 'vision:continue' }), expected)
})

test('Codex uses the managed executable lease through success and refusal and never falls back', async () => {
  const config: ModelConfig = {
    providerId: 'codex-cli', id: 'requested', baseUrl: 'codex://local', contextTokens: 32_768, maxTokens: 1024,
  }
  await assert.rejects(complete(config, request, undefined, async () => ({ ok: false, code: 'codex_corrupted' })),
    failure('codex_corrupted', true))
  for (const mode of ['ok', 'text-only']) {
    let releases = 0
    const reply = complete(config, request, undefined, async () => ({
      ok: true, lease: {
        executable: { command: [process.execPath, fixture, 'codex-cli', mode], direct: true },
        release() { releases++ },
      },
    }))
    if (mode === 'ok') assert.deepEqual(await reply, expected)
    else await assert.rejects(reply, failure('vision_unsupported', true))
    assert.equal(releases, 1)
  }
})

test('Claude rejects tools, denials, extra turns and invalid cached usage even alongside a successful result', async () => {
  assert.deepEqual(await run('claude-code', 'alias'), expected)
  for (const mode of [
    'offered', 'denial', 'blocked', 'multi', 'search', 'negative', 'double', 'late-tool', 'destination',
    'progress', 'hook', 'auxiliary',
  ]) {
    await assert.rejects(run('claude-code', mode), failure('incompatible_schema'), mode)
  }
  assert.deepEqual(await run('claude-code', 'length', { stage: 'vision:continue' }),
    { ...expected, text: expected.text.slice(0, -1), finish: 'length' })
})
