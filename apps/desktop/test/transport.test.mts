import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { Queue } from '../src/queue.ts'
import { probe } from '../src/probe.ts'
import {
  classifyHttp4xxError,
  complete,
  createCodexAuthController,
  isAllowedCodexLoginUrl,
  isExplicitAnthropicToolUnsupported,
  isExplicitGoogleStructuredUnsupported,
  isExplicitOllamaStructuredUnsupported,
  listCodexModels,
  listHttpModels,
  probeProviderConnection,
  resetTransportCapabilityCaches,
  resolveCodexExecutable,
} from '../src/transport.ts'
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
  if (action === 'progress' || action === 'stall') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.write(' ')
    if (action === 'stall') return
    for (let i = 0; i < 10; i++) {
      await new Promise(resolve => setTimeout(resolve, 45))
      res.write(' ')
    }
    return res.end(JSON.stringify(answer))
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
test('HTTP extraction inactivity clocks follow chunks, then stop once if no new data arrives', async () => {
  let chunks = 0
  const working = { ...request, timeoutMs: 300, onProviderData: () => chunks++ }
  try {
    action = 'progress'
    assert.deepEqual(await complete(config, working), reply)
    assert.ok(chunks >= 2)
    action = 'stall'
    await assert.rejects(complete(config, working), /inference_timeout/)
    assert.equal(seen.length, 2)
  } finally {
    seen.length = 0
    action = undefined
  }
})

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
    sent = { url, body: JSON.parse(options.body), auth: new Headers(options.headers).get('authorization'), redirect: options.redirect }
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
  ]) {
    await assert.rejects(probe({ ...config, ...change }), /invalid_connection/)
    await assert.rejects(probe({ ...config, ...change }, undefined, async () => {
      throw Error('unvalidated target reached the transport')
    }), /invalid_connection/)
  }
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
  'wrong-store',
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

test('Codex direct codex-app-server invocation omits app-server --stdio and enforces cli_auth_credentials_store="keyring"', async () => {
  assert.deepEqual(await complete(cli, request, AbortSignal.timeout(9000), { command: fixtureExe('check-direct-args'), direct: true }), reply)
  assert.deepEqual(await listCodexModels(AbortSignal.timeout(9000), { command: fixtureExe('check-direct-args'), direct: true }), {
    status: 'ready',
    models: [],
  })
  assert.deepEqual(await complete(cli, request, AbortSignal.timeout(9000), fixtureExe('check-cli-args')), reply)
  await assert.rejects(complete(cli, request, AbortSignal.timeout(9000), fixtureExe('wrong-store')), /provider_unavailable/)
})

function stageCodexFixture(rootDir: string) {
  const pkgDir = join(rootDir, 'codex')
  const binDir = join(pkgDir, 'bin')
  const pathDir = join(pkgDir, 'codex-path')
  const resourcesDir = join(pkgDir, 'codex-resources')
  mkdirSync(binDir, { recursive: true })
  mkdirSync(pathDir, { recursive: true })
  mkdirSync(resourcesDir, { recursive: true })
  const ext = process.platform === 'win32' ? '.exe' : ''
  const entrypointRel = `bin/codex-app-server${ext}`
  const execServerRel = `bin/codex-exec-server${ext}`
  const entrypointPath = join(pkgDir, entrypointRel)
  const execServerPath = join(pkgDir, execServerRel)
  writeFileSync(entrypointPath, 'stub-app-server')
  writeFileSync(execServerPath, 'stub-exec-server')
  writeFileSync(join(pathDir, `rg${ext}`), 'stub-rg')
  if (process.platform !== 'win32') {
    chmodSync(entrypointPath, 0o755)
    chmodSync(execServerPath, 0o755)
  }
  const manifest = {
    layoutVersion: 1,
    version: '0.178.0',
    target: process.platform === 'win32' ? 'x86_64-pc-windows-msvc' : 'x86_64-unknown-linux-musl',
    variant: 'codex-app-server',
    entrypoint: entrypointRel,
    execServer: execServerRel,
    pathDir: 'codex-path',
    resourcesDir: 'codex-resources',
  }
  writeFileSync(join(pkgDir, 'codex-package.json'), JSON.stringify(manifest))
  return { pkgDir, entrypointPath, execServerPath, pathDir, resourcesDir, manifest, entrypointRel, execServerRel }
}

test('resolveCodexExecutable validates codex-package.json, containment, versions.json hashes, and release-vs-dev boundary', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'free-codex-pkg-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))

  const prevPkg = process.env.FREE_CODEX_PACKAGE
  const prevReq = process.env.FREE_CODEX_REQUIRED
  const prevDev = process.env.FREE_CODEX_DEV_FALLBACK
  const prevHome = process.env.CODEX_HOME
  t.after(() => {
    for (const [k, v] of [
      ['FREE_CODEX_PACKAGE', prevPkg],
      ['FREE_CODEX_REQUIRED', prevReq],
      ['FREE_CODEX_DEV_FALLBACK', prevDev],
      ['CODEX_HOME', prevHome],
    ] as const) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  // 1. Valid codex-package.json + versions.json per-file hashes
  const staged = stageCodexFixture(dir)
  const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex')
  writeFileSync(
    join(dir, 'versions.json'),
    JSON.stringify({
      codex: {
        version: staged.manifest.version,
        target: staged.manifest.target,
        entrypoint: staged.entrypointRel,
        files: {
          'codex-package.json': sha(join(staged.pkgDir, 'codex-package.json')),
          [staged.entrypointRel]: sha(staged.entrypointPath),
          [staged.execServerRel]: sha(staged.execServerPath),
        },
      },
    }),
  )
  const resolved = resolveCodexExecutable(staged.pkgDir, { required: true })
  assert.ok(resolved)
  assert.equal(resolved.direct, true)
  assert.deepEqual(resolved.command, [realpathSync.native(staged.entrypointPath), '--listen', 'stdio://'])
  assert.equal(resolved.env?.PATH?.split(delimiter)[0], realpathSync.native(staged.pathDir))

  // 2. Tampered file fails SHA-256 verification against versions.json
  writeFileSync(staged.entrypointPath, 'tampered-binary')
  assert.equal(resolveCodexExecutable(staged.pkgDir, { required: true, devFallback: true }), null)
  rmSync(join(dir, 'versions.json'))
  writeFileSync(staged.entrypointPath, 'stub-app-server')
  if (process.platform !== 'win32') chmodSync(staged.entrypointPath, 0o755)
  assert.ok(resolveCodexExecutable(staged.pkgDir, { required: true }))

  // 3. Traversal / wrong variant / wrong layoutVersion / Windows missing resourcesDir fail closed (even with devFallback: true)
  writeFileSync(
    join(staged.pkgDir, 'codex-package.json'),
    JSON.stringify({ ...staged.manifest, entrypoint: '../escape' }),
  )
  assert.equal(resolveCodexExecutable(staged.pkgDir, { devFallback: true }), null)

  writeFileSync(
    join(staged.pkgDir, 'codex-package.json'),
    JSON.stringify({ ...staged.manifest, variant: 'codex-cli' }),
  )
  assert.equal(resolveCodexExecutable(staged.pkgDir, { devFallback: true }), null)

  writeFileSync(
    join(staged.pkgDir, 'codex-package.json'),
    JSON.stringify({ ...staged.manifest, layoutVersion: 2 }),
  )
  assert.equal(resolveCodexExecutable(staged.pkgDir, { devFallback: true }), null)

  const { resourcesDir: _omitResources, ...withoutResources } = staged.manifest
  writeFileSync(
    join(staged.pkgDir, 'codex-package.json'),
    JSON.stringify({ ...withoutResources, target: 'x86_64-pc-windows-msvc' }),
  )
  assert.equal(resolveCodexExecutable(staged.pkgDir, { devFallback: true }), null)
  writeFileSync(
    join(staged.pkgDir, 'codex-package.json'),
    JSON.stringify({ ...withoutResources, target: 'x86_64-unknown-linux-musl' }),
  )
  assert.ok(resolveCodexExecutable(staged.pkgDir, { required: true }))

  // 4. Symlinked pkgDir / pathDir fails closed
  const linkedPkg = join(dir, 'codex-link')
  let symlinkTested = false
  try {
    symlinkSync(staged.pkgDir, linkedPkg, process.platform === 'win32' ? 'junction' : 'dir')
    symlinkTested = true
  } catch {
    // Unprivileged Windows sandbox may forbid creating directory links.
  }
  if (symlinkTested) {
    writeFileSync(join(staged.pkgDir, 'codex-package.json'), JSON.stringify(staged.manifest))
    assert.equal(resolveCodexExecutable(linkedPkg, { devFallback: true }), null)
  }

  // 5. Missing package boundary: FREE_CODEX_REQUIRED=1 fails closed (even if FREE_CODEX_DEV_FALLBACK=1)
  const missingPkg = join(dir, 'missing-codex')
  process.env.FREE_CODEX_PACKAGE = missingPkg
  process.env.FREE_CODEX_REQUIRED = '1'
  process.env.FREE_CODEX_DEV_FALLBACK = '1'
  process.env.CODEX_HOME = join(dir, 'codex-home')
  assert.equal(resolveCodexExecutable(), null)
  assert.deepEqual(await listCodexModels(AbortSignal.timeout(9000)), { status: 'not_installed', models: [] })
  await assert.rejects(complete(cli, request, AbortSignal.timeout(9000)), /provider_unavailable/)

  // 6. Missing package without devFallback also fails closed
  delete process.env.FREE_CODEX_REQUIRED
  delete process.env.FREE_CODEX_DEV_FALLBACK
  assert.equal(resolveCodexExecutable(), null)
  assert.deepEqual(await listCodexModels(AbortSignal.timeout(9000)), { status: 'not_installed', models: [] })
  await assert.rejects(complete(cli, request, AbortSignal.timeout(9000)), /provider_unavailable/)

  // 7. FREE_CODEX_DEV_FALLBACK=1 without FREE_CODEX_REQUIRED returns dev fallback
  process.env.FREE_CODEX_DEV_FALLBACK = '1'
  assert.deepEqual(resolveCodexExecutable(), { command: ['codex'], direct: false })

  // 8. Required mode with missing CODEX_HOME fails closed without touching ~/.codex
  delete process.env.FREE_CODEX_DEV_FALLBACK
  process.env.FREE_CODEX_REQUIRED = '1'
  delete process.env.CODEX_HOME
  assert.deepEqual(await listCodexModels(AbortSignal.timeout(9000), fixtureExe('catalog-empty')), {
    status: 'error',
    models: [],
  })
  await assert.rejects(complete(cli, request, AbortSignal.timeout(9000), fixtureExe('ok')), /provider_unavailable/)

  // 9. Explicit CODEX_HOME is passed through cleanly
  const isolatedHome = join(dir, 'isolated-codex-home')
  const marker = join(dir, 'seen-codex-home.txt')
  process.env.CODEX_HOME = isolatedHome
  assert.deepEqual(await listCodexModels(AbortSignal.timeout(9000), fixtureExe('check-codex-home:' + marker)), {
    status: 'ready',
    models: [],
  })
  assert.equal(readFileSync(marker, 'utf8'), isolatedHome)
})

test('isAllowedCodexLoginUrl allows only official HTTPS auth.openai.com OAuth/device endpoints', () => {
  for (const valid of [
    'https://auth.openai.com/oauth/authorize',
    'https://auth.openai.com/oauth/authorize/',
    'https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_123&state=fake-state',
    'https://auth.openai.com/codex/device',
    'https://auth.openai.com/codex/device?user_code=FAKE-CODE',
  ]) {
    assert.equal(isAllowedCodexLoginUrl(valid), true, valid)
  }

  for (const invalid of [
    '',
    ' ',
    'https://auth.openai.com/oauth/authorize?a=1 b=2',
    'https://auth.openai.com/oauth/authorize\n',
    'https://auth.openai.com\\oauth\\authorize',
    'http://auth.openai.com/oauth/authorize',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,hi',
    'https://example.test/oauth/authorize',
    'https://auth.openai.com.evil.com/oauth/authorize',
    'https://evil.auth.openai.com/oauth/authorize',
    'https://auth.openai.com./oauth/authorize',
    'https://127.0.0.1/oauth/authorize',
    'https://[::1]/oauth/authorize',
    'https://auth.openai.com:443/oauth/authorize',
    'https://auth.openai.com:8443/oauth/authorize',
    'https://user@auth.openai.com/oauth/authorize',
    'https://auth.openai.com/oauth/authorize#frag',
    'https://auth.openai.com/oauth/authorize#',
    'https://auth.openai.com/',
    'https://auth.openai.com/oauth/../codex/device',
  ]) {
    assert.equal(isAllowedCodexLoginUrl(invalid), false, invalid)
  }
})

test('createCodexAuthController covers status, login, untrusted URL rejection, cancel, logout, and dispose', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'free-codex-auth-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))

  // 1. not_installed & ENOENT
  const missingCtrl = createCodexAuthController(() => null)
  assert.deepEqual(await missingCtrl.status(), { state: 'not_installed' })
  await assert.rejects(missingCtrl.startLogin(), (err: Error) => err.message === 'provider_unavailable')
  assert.deepEqual(await missingCtrl.cancelLogin(), { cancelled: true })
  await missingCtrl.dispose()

  const enoentCtrl = createCodexAuthController(() => ['nonexistent-codex-' + randomUUID()])
  assert.deepEqual(await enoentCtrl.status(), { state: 'not_installed' })
  await enoentCtrl.dispose()

  // 2. config/read keyring/host checks & account/read error mapping without leaking PII
  assert.deepEqual(await createCodexAuthController(() => fixtureExe('wrong-store')).status(), {
    state: 'error',
    errorCode: 'keyring_unavailable',
  })
  assert.deepEqual(await createCodexAuthController(() => fixtureExe('wrong-host')).status(), {
    state: 'error',
    errorCode: 'provider_unavailable',
  })
  assert.deepEqual(await createCodexAuthController(() => fixtureExe('account-keyring-error')).status(), {
    state: 'error',
    errorCode: 'keyring_unavailable',
  })
  assert.deepEqual(await createCodexAuthController(() => fixtureExe('unauth')).status(), {
    state: 'unauthenticated',
  })
  const authedStatus = await createCodexAuthController(() => fixtureExe('ok')).status()
  assert.deepEqual(authedStatus, { state: 'authenticated' })
  assert.equal(JSON.stringify(authedStatus).includes('fake@example.test'), false)
  assert.equal(JSON.stringify(authedStatus).includes('FakeWorkspace'), false)

  // 3. Untrusted authUrl & upstream error sanitization
  const untrustedCtrl = createCodexAuthController(() => fixtureExe('login-untrusted-url'))
  await assert.rejects(untrustedCtrl.startLogin(), (err: Error) => err.message === 'codex_login_failed' && !err.message.includes('evil.example.test'))
  await untrustedCtrl.dispose()

  const startErrCtrl = createCodexAuthController(() => fixtureExe('login-start-error'))
  await assert.rejects(startErrCtrl.startLogin(), (err: Error) => err.message === 'codex_login_failed' && !err.message.includes('secret upstream'))
  await startErrCtrl.dispose()

  const startUnauthCtrl = createCodexAuthController(() => fixtureExe('login-start-unauth'))
  await assert.rejects(startUnauthCtrl.startLogin(), (err: Error) => err.message === 'credential_rejected')
  await startUnauthCtrl.dispose()

  const wrongStoreLogin = createCodexAuthController(() => fixtureExe('wrong-store'))
  await assert.rejects(wrongStoreLogin.startLogin(), (err: Error) => err.message === 'keyring_unavailable')
  await wrongStoreLogin.dispose()

  // 4. Device URL login & completion error mapping
  const deviceCtrl = createCodexAuthController(() => fixtureExe('login-device'))
  const deviceStarted = await deviceCtrl.startLogin()
  assert.equal(deviceStarted.loginId, 'login-device-1')
  assert.equal(deviceStarted.authUrl, 'https://auth.openai.com/codex/device?user_code=FAKE-CODE')
  for (let i = 0; i < 40; i++) {
    const st = await deviceCtrl.status()
    if (st.state === 'authenticated') break
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.deepEqual(await deviceCtrl.status(), { state: 'authenticated' })
  await deviceCtrl.dispose()

  const completeErrCtrl = createCodexAuthController(() => fixtureExe('login-complete-error'))
  await completeErrCtrl.startLogin()
  for (let i = 0; i < 40; i++) {
    const st = await completeErrCtrl.status()
    if (st.state === 'error') break
    await new Promise((r) => setTimeout(r, 20))
  }
  const errStatus = await completeErrCtrl.status()
  assert.deepEqual(errStatus, { state: 'error', errorCode: 'codex_login_failed' })
  assert.equal(JSON.stringify(errStatus).includes('raw upstream'), false)
  await completeErrCtrl.dispose()

  const completeKeyringCtrl = createCodexAuthController(() => fixtureExe('login-complete-keyring'))
  await completeKeyringCtrl.startLogin()
  for (let i = 0; i < 40; i++) {
    const st = await completeKeyringCtrl.status()
    if (st.state === 'error') break
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.deepEqual(await completeKeyringCtrl.status(), { state: 'error', errorCode: 'keyring_unavailable' })
  await completeKeyringCtrl.dispose()

  // 5. Responsive cancel & hung-cancel (SIGKILL after grace wait)
  const pendingCtrl = createCodexAuthController(() => fixtureExe('login-pending'))
  const p1 = await pendingCtrl.startLogin()
  assert.deepEqual(await pendingCtrl.status(), { state: 'pending', loginId: p1.loginId, authUrl: p1.authUrl })
  assert.deepEqual(await pendingCtrl.cancelLogin(), { cancelled: true })
  assert.deepEqual(await pendingCtrl.status(), { state: 'unauthenticated' })
  await pendingCtrl.dispose()

  const cancelMarker = join(dir, 'cancel-marker.txt')
  const hungCtrl = createCodexAuthController(() => fixtureExe('login-pending-hung-cancel:' + cancelMarker))
  await hungCtrl.startLogin()
  assert.deepEqual(await hungCtrl.cancelLogin(), { cancelled: true })
  assert.equal(readFileSync(cancelMarker, 'utf8'), 'cancel-called')
  assert.deepEqual(await hungCtrl.status(), { state: 'unauthenticated' })
  await hungCtrl.dispose()

  // 6. Serialized startLogin replaces prior pending login & shutdown aborts active login
  let currentMode = 'login-pending'
  const shutdown = new AbortController()
  const serialCtrl = createCodexAuthController(() => fixtureExe(currentMode), shutdown.signal)
  const first = await serialCtrl.startLogin()
  assert.equal(first.loginId, 'login-pending-1')
  currentMode = 'login-success'
  const second = await serialCtrl.startLogin()
  assert.equal(second.loginId, 'login-123')
  for (let i = 0; i < 40; i++) {
    if ((await serialCtrl.status()).state === 'authenticated') break
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.deepEqual(await serialCtrl.status(), { state: 'authenticated' })

  // 7. Logout success & failure cases
  currentMode = 'logout-ok'
  assert.deepEqual(await serialCtrl.logout(), { state: 'unauthenticated' })
  assert.deepEqual(await serialCtrl.status(), { state: 'unauthenticated' })
  currentMode = 'logout-fail'
  await assert.rejects(serialCtrl.logout(), (err: Error) => err.message === 'provider_unavailable')
  currentMode = 'logout-still-authed'
  await assert.rejects(serialCtrl.logout(), (err: Error) => err.message === 'codex_login_failed')

  shutdown.abort()
  await assert.rejects(serialCtrl.startLogin(), (err: Error) => err.message === 'cancelled')
})

test('createCodexAuthController awaits child termination on concurrent completion cleanup and timeout grace window', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'free-codex-auth-cleanup-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))

  // 1. Concurrent reader completion + dispose/cancel waits for child exit before resolving.
  const lingerPidFile = join(dir, 'linger.pid')
  const lingerCtrl = createCodexAuthController(() => fixtureExe('login-complete-linger:' + lingerPidFile))
  await lingerCtrl.startLogin()
  for (let i = 0; i < 40; i++) {
    if ((await lingerCtrl.status()).state === 'authenticated') break
    await new Promise((r) => setTimeout(r, 10))
  }
  await lingerCtrl.dispose()
  const lingerPid = Number(readFileSync(lingerPidFile, 'utf8').trim())
  assert.throws(() => process.kill(lingerPid, 0))

  // 2. Timeout firing keeps activeLogin/retiringCleanup tracked during the 500ms grace window so dispose/cancel kills & awaits exit.
  const cancelMarker = join(dir, 'timeout-cancel.txt')
  const timeoutPidFile = join(dir, 'timeout.pid')
  const timeoutCtrl = createCodexAuthController(
    () => fixtureExe(`login-pending-hung-cancel:${cancelMarker}|${timeoutPidFile}`),
    undefined,
    { loginTimeoutMs: 60 },
  )
  await timeoutCtrl.startLogin()
  for (let i = 0; i < 60; i++) {
    if (existsSync(cancelMarker)) break
    await new Promise((r) => setTimeout(r, 15))
  }
  assert.equal(readFileSync(cancelMarker, 'utf8'), 'cancel-called')
  // Immediately dispose while the 500ms timeout grace window is active; dispose must kill & reap child before returning.
  await timeoutCtrl.dispose()
  const timeoutPid = Number(readFileSync(timeoutPidFile, 'utf8').trim())
  assert.throws(() => process.kill(timeoutPid, 0))
})

test('createCodexAuthController transitions pending login to error on early EOF and avoids transient pending during cancelLogin', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'free-codex-auth-challenger-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))

  // 1. Unexpected EOF without account/login/completed transitions immediately from pending to codex_login_failed.
  const eofCtrl = createCodexAuthController(() => fixtureExe('login-eof-early'))
  await eofCtrl.startLogin()
  let eofStatus = await eofCtrl.status()
  for (let i = 0; i < 50 && eofStatus.state === 'pending'; i++) {
    await new Promise((r) => setTimeout(r, 20))
    eofStatus = await eofCtrl.status()
  }
  assert.deepEqual(eofStatus, { state: 'error', errorCode: 'codex_login_failed' })
  await eofCtrl.dispose()

  // 2. Concurrent status() during cancelLogin()'s 500ms hung-cancel grace period awaits cleanup and never returns pending.
  const cancelMarker = join(dir, 'grace-cancel.txt')
  const pidFile = join(dir, 'grace-cancel.pid')
  const cancelCtrl = createCodexAuthController(() => fixtureExe(`login-pending-hung-cancel:${cancelMarker}|${pidFile}`))
  await cancelCtrl.startLogin()
  const cancelPromise = cancelCtrl.cancelLogin()
  const statusPromise = cancelCtrl.status()
  const [cancelRes, statusRes] = await Promise.all([cancelPromise, statusPromise])
  assert.deepEqual(cancelRes, { cancelled: true })
  assert.deepEqual(statusRes, { state: 'unauthenticated' })
  assert.equal(readFileSync(cancelMarker, 'utf8'), 'cancel-called')
  const pid = Number(readFileSync(pidFile, 'utf8').trim())
  assert.throws(() => process.kill(pid, 0))
  await cancelCtrl.dispose()
})

test('HTTP model alias returned by provider succeeds while explicit 404 still rejects model_not_found', async () => {
  action = 'wrong'
  seen = []
  try {
    const out = await complete({ ...config, id: 'gpt-4o' }, request)
    assert.deepEqual(out, reply)
    assert.equal(seen.length, 1)
    assert.equal(seen[0][2].model, 'gpt-4o')
  } finally {
    action = undefined
    seen = []
  }
})

test('openai-compatible sends truncate:false and enable_thinking:false with bounded retry cache; openai stays strictly OpenAI-safe', async (t) => {
  resetTransportCapabilityCaches()
  const bodies: Record<string, unknown>[] = []
  let rejectExtra = true
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: any) => {
    const body = JSON.parse(options.body)
    bodies.push(body)
    if (rejectExtra && ('truncate' in body || 'chat_template_kwargs' in body)) {
      return new Response(JSON.stringify({ error: { message: 'Extra inputs are not permitted: chat_template_kwargs' } }), { status: 422 })
    }
    return Response.json({
      model: body.model + '-2025-01-01',
      choices: [{ message: { content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 20 },
    })
  })

  // OpenAI strictly omits truncate & chat_template_kwargs
  const openaiCfg = { ...config, providerId: 'openai' as const, id: 'gpt-4o', baseUrl: 'https://api.openai.com/v1' }
  assert.deepEqual(await complete(openaiCfg, request), { text, inputTokens: 100, outputTokens: 20 })
  assert.equal(bodies.length, 1)
  assert.equal('truncate' in bodies[0]!, false)
  assert.equal('chat_template_kwargs' in bodies[0]!, false)
  assert.equal(bodies[0]!.store, false)
  assert.equal(bodies[0]!.max_completion_tokens, 256)

  // openai-compatible sends extra kwargs first, retries without on 422, and caches for subsequent calls
  bodies.length = 0
  const compatCfg = { ...config, id: 'compat-alias-test' }
  assert.deepEqual(await complete(compatCfg, request), { text, inputTokens: 100, outputTokens: 20 })
  assert.equal(bodies.length, 2)
  assert.equal(bodies[0]!.truncate, false)
  assert.deepEqual(bodies[0]!.chat_template_kwargs, { enable_thinking: false })
  assert.equal('truncate' in bodies[1]!, false)
  assert.equal('chat_template_kwargs' in bodies[1]!, false)

  // Cached: next call omits extra kwargs on attempt 1
  bodies.length = 0
  assert.deepEqual(await complete(compatCfg, request), { text, inputTokens: 100, outputTokens: 20 })
  assert.equal(bodies.length, 1)
  assert.equal('truncate' in bodies[0]!, false)
  assert.equal('chat_template_kwargs' in bodies[0]!, false)

  // Different model still sends extra kwargs when server accepts them
  rejectExtra = false
  bodies.length = 0
  assert.deepEqual(await complete({ ...config, id: 'compat-supports-extra' }, request), { text, inputTokens: 100, outputTokens: 20 })
  assert.equal(bodies.length, 1)
  assert.equal(bodies[0]!.truncate, false)
  assert.deepEqual(bodies[0]!.chat_template_kwargs, { enable_thinking: false })
})

test('prompt-only fallback retries on 400/422 structured-output error, caches, and retains client-side validation', async (t) => {
  resetTransportCapabilityCaches()
  const bodies: Record<string, unknown>[] = []
  let content = '```json\n' + text + '\n```'
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: any) => {
    const body = JSON.parse(options.body)
    bodies.push(body)
    if (body.response_format) {
      return new Response(JSON.stringify({ error: { message: 'Unsupported parameter: response_format json_schema' } }), { status: 400 })
    }
    return Response.json({
      model: body.model,
      choices: [{ message: { content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 90, completion_tokens: 15 },
    })
  })

  const cfg = { ...config, providerId: 'openai' as const, id: 'legacy-model', baseUrl: 'https://api.openai.com/v1' }
  const out = await complete(cfg, request)
  assert.equal(out.text, text)
  assert.equal(bodies.length, 2)
  assert.ok(bodies[0]!.response_format)
  assert.equal(bodies[1]!.response_format, undefined)
  assert.match((bodies[1]!.messages as any[])[0].content, /Return ONLY a single valid JSON object/)

  // Cached: second call goes directly to prompt-only
  bodies.length = 0
  await complete(cfg, request)
  assert.equal(bodies.length, 1)
  assert.equal(bodies[0]!.response_format, undefined)

  // Client-side validation still rejects missing required fields / extra properties in prompt-only mode
  content = JSON.stringify({ wrong: 1 })
  await assert.rejects(complete(cfg, request), /incompatible_schema/)
  content = 'not json at all'
  await assert.rejects(complete(cfg, request), /incompatible_schema/)
})

test('responseFormat supports json_object and text without schema, and maps length finish for assistant stages', async (t) => {
  resetTransportCapabilityCaches()
  const bodies: Record<string, unknown>[] = []
  let finish = 'stop'
  let content = '{"answer":"42"}'
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: any) => {
    const body = JSON.parse(options.body)
    bodies.push(body)
    return Response.json({
      model: body.model,
      choices: [{ message: { content }, finish_reason: finish }],
      usage: { prompt_tokens: 50, completion_tokens: 10 },
    })
  })

  const openaiCfg = { ...config, providerId: 'openai' as const, id: 'gpt-4o', baseUrl: 'https://api.openai.com/v1' }
  const jsonReply = await complete(openaiCfg, { stage: 'chat', system: 'Sys', user: 'Hi', responseFormat: 'json_object', max_tokens: 256 })
  assert.equal(jsonReply.text, '{"answer":"42"}')
  assert.deepEqual(bodies[0]!.response_format, { type: 'json_object' })

  content = 'plain text'
  const textReply = await complete(openaiCfg, { stage: 'chat', system: 'Sys', user: 'Hi', responseFormat: 'text', max_tokens: 256 })
  assert.equal(textReply.text, 'plain text')
  assert.equal(bodies[1]!.response_format, undefined)

  finish = 'length'
  await assert.rejects(
    complete(openaiCfg, { stage: 'schema', system: 'Sys', user: 'Hi', responseFormat: 'json_object', max_tokens: 256 }),
    /model_output_truncated/,
  )
})

test('Desktop discovery uses Studio probe statuses and keeps native credential and redirect guards', async t => {
  const apiKey = randomUUID()
  const urls: string[] = []
  const replies = [
    Response.json({ models: [{ name: 'models/gemini' }], nextPageToken: 'more' }),
    Response.json({ models: [], nextPageToken: 1 }),
    Response.json({ error: { status: 'API_KEY_INVALID' } }, { status: 400 }),
    Response.json({ models: [{ name: 'models/gemini' }], nextPageToken: apiKey }),
  ]
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    urls.push(url)
    assert.equal(init.redirect, 'error')
    assert.equal(new Headers(init.headers).get('x-goog-api-key'), apiKey)
    return replies.shift()!
  })
  const input = { provider: 'google' as const, apiKey }
  const malformed = await probeProviderConnection(input)
  assert.equal(malformed.status, 'invalid_response')
  assert.deepEqual(malformed.catalog, [])
  assert.equal((await probeProviderConnection(input)).status, 'authentication_failed')
  const echoed = await probeProviderConnection(input)
  assert.notEqual(echoed.status, 'connected')
  assert.deepEqual(echoed.catalog, [])
  assert.equal(urls.length, 4)
  assert.equal(JSON.stringify({ urls, echoed }).includes(apiKey), false)
})

test('listHttpModels fetches sorted deduplicated models with destination, auth, redirect, size, and abort guards', async (t) => {
  const modelsServer = createServer((req, res) => {
    if (req.url === '/v1/models') {
      if (req.headers.authorization === 'Bearer bad-key') {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'zeta-1' },
          { id: 'alpha-1' },
          { id: 'alpha-1' },
          { id: 'bad space' },
          { id: 'http://smuggled' },
          { id: 'beta:latest' },
        ],
      }))
      return
    }
    if (req.url === '/redirect/models') {
      res.writeHead(302, { location: '/v1/models' })
      res.end()
      return
    }
    if (req.url === '/huge/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'x'.repeat(1024 * 1024 + 64) }] }))
      return
    }
    res.writeHead(500)
    res.end()
  })
  await new Promise<void>((r) => modelsServer.listen(0, '127.0.0.1', r))
  t.after(() => {
    modelsServer.closeAllConnections()
    modelsServer.close()
  })
  const port = (modelsServer.address() as any).port

  const list = await listHttpModels({
    providerId: 'openai-compatible',
    baseUrl: `http://127.0.0.1:${port}/v1/chat/completions/`,
    apiKey: 'good-key',
  })
  assert.deepEqual(list, [{ id: 'alpha-1' }, { id: 'beta:latest' }, { id: 'zeta-1' }])

  await assert.rejects(
    listHttpModels({ providerId: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'bad-key' }),
    /credential_rejected/,
  )
  await assert.rejects(
    listHttpModels({ providerId: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/redirect` }),
    /provider_unavailable/,
  )
  await assert.rejects(
    listHttpModels({ providerId: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/huge` }),
    /provider_unavailable/,
  )
  await assert.rejects(
    listHttpModels({ providerId: 'openai' }),
    /credential_missing/,
  )
  await assert.rejects(
    listHttpModels({ providerId: 'openai-compatible', baseUrl: 'http://remote.invalid/v1', apiKey: 'secret' }),
    /invalid_connection/,
  )
  await assert.rejects(
    listHttpModels({ providerId: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1` }, AbortSignal.abort()),
    /cancelled/,
  )
})

test('createCodexAuthController preserves codex_platform_blocked across status, startLogin, and logout', async () => {
  const blockedCtrl = createCodexAuthController(async () => ({
    ok: false as const,
    code: 'codex_platform_blocked' as any,
  }))
  assert.deepEqual(await blockedCtrl.status(), { state: 'error', errorCode: 'codex_platform_blocked' })
  await assert.rejects(blockedCtrl.startLogin(), (err: Error) => err.message === 'codex_platform_blocked')
  await assert.rejects(blockedCtrl.logout(), (err: Error) => err.message === 'codex_platform_blocked')
  await blockedCtrl.dispose()
})

test('probe succeeds via prompt-only fallback after explicit 400/422 response_format refusal while keeping hidden check strict when accepted', async (t) => {
  resetTransportCapabilityCaches()
  const bodies: Record<string, unknown>[] = []
  let mode: 'ok' | 'bad-check' = 'ok'

  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: any) => {
    const body = JSON.parse(options.body)
    bodies.push(body)
    if ('truncate' in body || 'chat_template_kwargs' in body) {
      return new Response(
        JSON.stringify({ error: { message: 'Unknown parameter: chat_template_kwargs' } }),
        { status: 422 },
      )
    }
    if (body.response_format) {
      return new Response(
        JSON.stringify({ error: { message: 'response_format json_schema is not supported by this server' } }),
        { status: 400 },
      )
    }
    const sys = String(body.messages[0].content)
    const match = /"enum":\["([a-f0-9]{32})"\]/.exec(sys)
    assert.ok(match, 'prompt-only probe retry must include the challenge schema in system prompt')
    const check = mode === 'ok' ? match[1] : '0'.repeat(32)
    return Response.json({
      model: body.model,
      choices: [{ message: { content: '```json\n' + JSON.stringify({ title: 'Atlante', check }) + '\n```' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 95, completion_tokens: 20 },
    })
  })

  const promptOnlyCfg = {
    ...config,
    providerId: 'openai-compatible' as const,
    id: 'prompt-only-probe-model',
    baseUrl: 'http://127.0.0.1:18080/v1',
  }

  // First probe: drops extra kwargs (422), then drops response_format (400), then succeeds in prompt-only mode.
  await probe(promptOnlyCfg)
  assert.equal(bodies.length, 3)
  // Attempt 1 & 2 (with response_format) NEVER leak the hidden challenge token into messages.
  const firstCheck = (bodies[0]!.response_format as any).json_schema.schema.properties.check.enum[0]
  assert.equal(JSON.stringify(bodies[0]!.messages).includes(firstCheck), false)
  assert.equal(JSON.stringify(bodies[1]!.messages).includes(firstCheck), false)
  // Attempt 3 omits response_format and embeds the challenge schema for prompt-only fallback.
  assert.equal(bodies[2]!.response_format, undefined)
  assert.ok(JSON.stringify(bodies[2]!.messages).includes(firstCheck))

  // Cached: second probe uses prompt-only directly in 1 request.
  bodies.length = 0
  await probe(promptOnlyCfg)
  assert.equal(bodies.length, 1)
  assert.equal(bodies[0]!.response_format, undefined)

  // Prompt-only probe still rejects a wrong challenge token.
  mode = 'bad-check'
  await assert.rejects(probe(promptOnlyCfg), /incompatible_schema/)
  resetTransportCapabilityCaches()
})

test('probe 422 rejecting chat_template_kwargs while echoing response_format retries WITH response_format and keeps hidden challenge secret', async (t) => {
  resetTransportCapabilityCaches()
  const bodies: Record<string, unknown>[] = []

  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: any) => {
    const body = JSON.parse(options.body)
    bodies.push(body)
    if ('truncate' in body || 'chat_template_kwargs' in body) {
      // Echo the full request payload (including "response_format") inside a Pydantic-style 422 extra_forbidden error.
      return new Response(
        JSON.stringify({
          detail: [
            {
              type: 'extra_forbidden',
              loc: ['body', 'chat_template_kwargs'],
              msg: 'Extra inputs are not permitted',
              input: body,
            },
          ],
        }),
        { status: 422 },
      )
    }
    assert.ok(body.response_format, 'retry after extra_forbidden MUST keep response_format intact')
    const check = body.response_format.json_schema.schema.properties.check.enum[0]
    assert.equal(
      JSON.stringify(body.messages).includes(check),
      false,
      'retry MUST NOT expose the hidden challenge in messages',
    )
    return Response.json({
      model: body.model,
      choices: [{ message: { content: JSON.stringify({ title: 'Atlante', check }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 90, completion_tokens: 20 },
    })
  })

  const cfg = {
    ...config,
    providerId: 'openai-compatible' as const,
    id: 'strict-pydantic-echo-model',
    baseUrl: 'http://127.0.0.1:18081/v1',
  }

  await probe(cfg)
  assert.equal(bodies.length, 2)
  assert.ok('chat_template_kwargs' in bodies[0]!)
  assert.equal('chat_template_kwargs' in bodies[1]!, false)
  assert.ok(bodies[1]!.response_format)

  // Subsequent probe MUST stay in structured-output mode (not cached as prompt-only) in 1 request.
  bodies.length = 0
  await probe(cfg)
  assert.equal(bodies.length, 1)
  assert.ok(bodies[0]!.response_format)
  const secondCheck = (bodies[0]!.response_format as any).json_schema.schema.properties.check.enum[0]
  assert.equal(JSON.stringify(bodies[0]!.messages).includes(secondCheck), false)
  resetTransportCapabilityCaches()
})

test('422 context-length and unrelated errors echoing chat_template_kwargs and response_format fail immediately without prompt-only fallback or cache poisoning', async (t) => {
  resetTransportCapabilityCaches()
  const bodies: Record<string, unknown>[] = []
  let mode: 'context-openai' | 'context-pydantic' | 'unrelated-pydantic' | 'ok' = 'context-openai'

  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: any) => {
    const body = JSON.parse(options.body)
    bodies.push(body)
    if (mode === 'context-openai') {
      return new Response(
        JSON.stringify({
          error: {
            message: "This model's maximum context length is 32768 tokens. However, your messages resulted in 41000 tokens.",
            type: 'invalid_request_error',
            code: 'context_length_exceeded',
          },
          request: body,
        }),
        { status: 422 },
      )
    }
    if (mode === 'context-pydantic') {
      return new Response(
        JSON.stringify({
          detail: [
            {
              type: 'value_error',
              loc: ['body', 'messages'],
              msg: 'Prompt exceeds maximum context length (41000 > 32768 tokens)',
              input: body,
            },
          ],
        }),
        { status: 422 },
      )
    }
    if (mode === 'unrelated-pydantic') {
      return new Response(
        JSON.stringify({
          detail: [
            {
              type: 'greater_than',
              loc: ['body', 'temperature'],
              msg: 'Input should be greater than 0',
              input: body,
            },
          ],
        }),
        { status: 422 },
      )
    }
    return Response.json({
      model: body.model,
      choices: [{ message: { content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 90, completion_tokens: 15 },
    })
  })

  const cfg = {
    ...config,
    providerId: 'openai-compatible' as const,
    id: 'echo-context-length-model',
    baseUrl: 'http://127.0.0.1:18082/v1',
  }

  // 1. OpenAI-style 422 context-length error echoing full request with chat_template_kwargs + response_format
  await assert.rejects(complete(cfg, request), (err: Error) => err.message === 'context_exceeded')
  assert.equal(bodies.length, 1, 'context-length error MUST fail immediately on attempt 1 without retrying')
  assert.ok('chat_template_kwargs' in bodies[0]!)
  assert.ok(bodies[0]!.response_format)

  // 2. Pydantic-style 422 context-length error echoing full request inside `input`
  bodies.length = 0
  mode = 'context-pydantic'
  await assert.rejects(complete(cfg, request), (err: Error) => err.message === 'context_exceeded')
  assert.equal(bodies.length, 1)
  assert.ok('chat_template_kwargs' in bodies[0]!)
  assert.ok(bodies[0]!.response_format)

  // 3. Unrelated Pydantic 422 echoing `input` with both keys MUST NOT drop extra kwargs or structured output
  bodies.length = 0
  mode = 'unrelated-pydantic'
  await assert.rejects(complete(cfg, request), (err: Error) => err.message === 'incompatible_schema')
  assert.equal(bodies.length, 1)
  assert.ok('chat_template_kwargs' in bodies[0]!)
  assert.ok(bodies[0]!.response_format)

  // 4. Subsequent normal call MUST still send BOTH chat_template_kwargs and response_format (caches untouched!)
  bodies.length = 0
  mode = 'ok'
  const out = await complete(cfg, request)
  assert.equal(out.text, text)
  assert.equal(bodies.length, 1)
  assert.deepEqual(bodies[0]!.chat_template_kwargs, { enable_thinking: false })
  assert.ok(bodies[0]!.response_format)
  resetTransportCapabilityCaches()
})

test('HTTP 400/422 schema-validation and nested schema-keyword errors never trigger prompt-only fallback or poison capability cache', async (t) => {
  resetTransportCapabilityCaches()
  const bodies: Record<string, unknown>[] = []
  let mode:
    | 'invalid-json-schema'
    | 'grammar-fail'
    | 'pydantic-schema-error'
    | 'nested-keyword-param'
    | 'fastapi-nested-loc'
    | 'fastapi-schema-oneof'
    | 'quoted-keyword-top-param'
    | 'in-context-enum'
    | 'quoted-enum'
    | 'quoted-nullable'
    | 'quoted-default'
    | 'does-not-support-enum'
    | 'does-not-support-format'
    | 'not-supported-pattern'
    | 'unsupported-oneof'
    | 'does-not-support-default'
    | 'ok' = 'invalid-json-schema'

  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: any) => {
    const body = JSON.parse(options.body)
    bodies.push(body)
    if (mode === 'invalid-json-schema') {
      return new Response(
        JSON.stringify({
          error: {
            message: "Invalid schema for response_format 'reply': additionalProperties must be false.",
            type: 'invalid_request_error',
            param: 'response_format',
            code: 'invalid_json_schema',
          },
        }),
        { status: 400 },
      )
    }
    if (mode === 'grammar-fail') {
      return new Response(
        JSON.stringify({
          error: {
            message: 'Grammar compilation failed for response_format json_schema',
            param: 'response_format',
          },
        }),
        { status: 400 },
      )
    }
    if (mode === 'pydantic-schema-error') {
      return new Response(
        JSON.stringify({
          detail: [
            {
              type: 'value_error',
              loc: ['body', 'response_format', 'json_schema'],
              msg: 'Invalid JSON schema: required array is missing field',
            },
          ],
        }),
        { status: 422 },
      )
    }
    if (mode === 'nested-keyword-param') {
      return new Response(
        JSON.stringify({
          error: {
            message: 'Unsupported keyword: pattern',
            type: 'invalid_request_error',
            param: 'response_format.json_schema.schema.properties.name.pattern',
          },
        }),
        { status: 400 },
      )
    }
    if (mode === 'fastapi-nested-loc') {
      return new Response(
        JSON.stringify({
          detail: [
            {
              type: 'value_error',
              loc: ['body', 'response_format', 'json_schema', 'schema', 'properties', 'name', 'pattern'],
              msg: 'Unsupported keyword: pattern',
            },
          ],
        }),
        { status: 422 },
      )
    }
    if (mode === 'fastapi-schema-oneof') {
      return new Response(
        JSON.stringify({
          detail: [
            {
              type: 'value_error',
              loc: ['body', 'response_format', 'json_schema', 'schema'],
              msg: 'oneOf is not supported in strict mode',
            },
          ],
        }),
        { status: 422 },
      )
    }
    if (mode === 'quoted-keyword-top-param') {
      return new Response(
        JSON.stringify({
          error: {
            message: "In context=('properties', 'name'), 'anyOf' is not permitted",
            type: 'invalid_request_error',
            param: 'response_format',
          },
        }),
        { status: 400 },
      )
    }
    if (mode === 'in-context-enum') {
      return new Response(
        JSON.stringify({
          error: {
            message: "In context=('properties', 'check'), 'enum' is not permitted",
            type: 'invalid_request_error',
            param: 'response_format',
          },
        }),
        { status: 400 },
      )
    }
    if (mode === 'quoted-enum') {
      return new Response(
        JSON.stringify({
          error: {
            message: "'enum' is not supported",
            type: 'invalid_request_error',
            param: 'response_format',
          },
        }),
        { status: 400 },
      )
    }
    if (mode === 'quoted-nullable') {
      return new Response(
        JSON.stringify({
          error: {
            message: "'nullable' is not allowed",
            type: 'invalid_request_error',
            param: 'response_format',
          },
        }),
        { status: 400 },
      )
    }
    if (mode === 'quoted-default') {
      return new Response(
        JSON.stringify({
          error: {
            message: "'default' is not permitted",
            type: 'invalid_request_error',
            param: 'response_format',
          },
        }),
        { status: 400 },
      )
    }
    if (mode === 'does-not-support-enum') {
      return new Response(
        JSON.stringify({
          error: {
            param: 'response_format',
            message: 'json_schema does not support enum',
          },
        }),
        { status: 400 },
      )
    }
    if (mode === 'does-not-support-format') {
      return new Response(
        JSON.stringify({
          error: {
            param: 'response_format',
            message: 'json_schema does not support format',
          },
        }),
        { status: 400 },
      )
    }
    if (mode === 'not-supported-pattern') {
      return new Response(
        JSON.stringify({
          error: {
            param: 'response_format',
            message: 'response_format schema error: not supported: pattern',
          },
        }),
        { status: 400 },
      )
    }
    if (mode === 'unsupported-oneof') {
      return new Response(
        JSON.stringify({
          error: {
            param: 'response_format',
            message: 'unsupported oneOf in json_schema',
          },
        }),
        { status: 400 },
      )
    }
    if (mode === 'does-not-support-default') {
      return new Response(
        JSON.stringify({
          error: {
            param: 'response_format',
            message: 'json_schema does not support default',
          },
        }),
        { status: 400 },
      )
    }
    return Response.json({
      model: body.model,
      choices: [{ message: { content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 90, completion_tokens: 15 },
    })
  })

  const cfg = {
    ...config,
    providerId: 'openai' as const,
    id: 'strict-schema-validation-model',
    baseUrl: 'https://api.openai.com/v1',
  }

  for (const nextMode of [
    'invalid-json-schema',
    'grammar-fail',
    'pydantic-schema-error',
    'nested-keyword-param',
    'fastapi-nested-loc',
    'fastapi-schema-oneof',
    'quoted-keyword-top-param',
    'in-context-enum',
    'quoted-enum',
    'quoted-nullable',
    'quoted-default',
    'does-not-support-enum',
    'does-not-support-format',
    'not-supported-pattern',
    'unsupported-oneof',
    'does-not-support-default',
  ] as const) {
    bodies.length = 0
    mode = nextMode
    await assert.rejects(complete(cfg, request), (err: Error) => err.message === 'incompatible_schema')
    assert.equal(bodies.length, 1, `${nextMode} MUST NOT retry in prompt-only mode`)
    assert.ok(bodies[0]!.response_format)
  }

  // Subsequent normal request MUST still use structured output (promptOnlyCache was NOT poisoned).
  bodies.length = 0
  mode = 'ok'
  const out = await complete(cfg, request)
  assert.equal(out.text, text)
  assert.equal(bodies.length, 1)
  assert.ok(bodies[0]!.response_format)
  resetTransportCapabilityCaches()
})

test('complete invokes beforeRetry before any 400/422 fallback retry and aborts without sending a second HTTP request when revoked', async (t) => {
  resetTransportCapabilityCaches()
  const bodies: Record<string, unknown>[] = []
  let revoked = false
  let errorMode: 'extra_kwargs' | 'structured_output' = 'extra_kwargs'

  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: any) => {
    const body = JSON.parse(options.body)
    bodies.push(body)
    // Connection is forgotten while attempt 1 is in flight.
    revoked = true
    if (errorMode === 'extra_kwargs') {
      return new Response(
        JSON.stringify({ error: { message: 'Unknown parameter: chat_template_kwargs' } }),
        { status: 422 },
      )
    }
    return new Response(
      JSON.stringify({ error: { message: 'response_format json_schema is not supported by this server' } }),
      { status: 400 },
    )
  })

  const beforeRetry = async () => {
    if (revoked) throw Error('connection_changed')
  }

  const compatCfg = {
    ...config,
    providerId: 'openai-compatible' as const,
    id: 'before-retry-compat',
    baseUrl: 'http://127.0.0.1:18083/v1',
  }
  await assert.rejects(
    complete(compatCfg, request, undefined, undefined, beforeRetry),
    (err: Error) => err.message === 'connection_changed',
  )
  assert.equal(bodies.length, 1, 'revoked connection MUST NOT receive extra-kwargs fallback retry')

  // Also test structured-output fallback retry path on OpenAI provider.
  bodies.length = 0
  revoked = false
  errorMode = 'structured_output'
  const openaiCfg = {
    ...config,
    providerId: 'openai' as const,
    id: 'before-retry-openai',
    baseUrl: 'https://api.openai.com/v1',
  }
  await assert.rejects(
    complete(openaiCfg, request, undefined, undefined, beforeRetry),
    (err: Error) => err.message === 'connection_changed',
  )
  assert.equal(bodies.length, 1, 'revoked connection MUST NOT receive prompt-only fallback retry')

  // Probe also aborts fallback retry when a remembered credential rotates mid-request.
  bodies.length = 0
  let currentKey = 'sk-probe-key-v1'
  const probeCfg = {
    ...config,
    providerId: 'openai-compatible' as const,
    id: 'before-retry-probe-rotate',
    baseUrl: 'http://127.0.0.1:18086/v1',
    apiKey: currentKey,
  }
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: any) => {
    bodies.push(JSON.parse(options.body))
    currentKey = 'sk-probe-key-v2'
    return new Response(
      JSON.stringify({ error: { message: 'Unknown parameter: chat_template_kwargs' } }),
      { status: 422 },
    )
  })
  await assert.rejects(
    probe(probeCfg, undefined, complete, async () => {
      if (currentKey !== probeCfg.apiKey) throw Error('connection_changed')
    }),
    (err: Error) => err.message === 'connection_changed',
  )
  assert.equal(bodies.length, 1, 'probe MUST NOT retry with obsolete rotated credential')
  resetTransportCapabilityCaches()
})

test('mode lists must describe the output mechanism, never a schema property', () => {
  for (const message of [
    'Property check in response_format only allows text.',
    'Field "check" in response_format: allowed values are text or json_object.',
    'Property check only supports text.',
    'response_format check only allows text.',
    'Only text is supported for property check in response_format.',
    'For property check, input should be text.',
    'Property check in response_format is not supported.',
    'Unsupported response_format. Property check only allows text.',
  ]) {
    assert.equal(classifyHttp4xxError(message), null, message)
    const error = { param: 'response_format', code: 'unsupported_parameter', message }
    assert.equal(classifyHttp4xxError(JSON.stringify({ error })), null, message)
  }
  for (const message of [
    'response_format only allows text.',
    'response_format: only text is supported.',
    'Unsupported response_format: allowed values are text and json_object.',
    'The response_format field only supports text or json_object.',
    'response_format.type: Input should be text or json_object.',
    'Only text and json_object are supported for response_format.',
  ]) {
    assert.equal(classifyHttp4xxError(message), 'structured_output', message)
  }
  const msg = 'Property check in response_format only allows text.'
  const detail = [
    { type: 'extra_forbidden', loc: ['body', 'response_format'], msg: 'Extra inputs are not permitted' },
    { type: 'value_error', loc: ['body', 'response_format', 'properties', 'check'], msg },
  ]
  assert.equal(classifyHttp4xxError(JSON.stringify({ detail: [detail[0]] })), 'structured_output')
  assert.equal(classifyHttp4xxError(JSON.stringify({ detail })), null)
  const contradictory = { ...detail[0], msg: 'Property check only allows text.' }
  assert.equal(classifyHttp4xxError(JSON.stringify({ detail: [contradictory] })), null)
})

test('an explicit provider refusal cannot override a separate property error', () => {
  for (const [classify, refusal] of [
    [isExplicitAnthropicToolUnsupported, 'Unsupported tool_choice'],
    [isExplicitGoogleStructuredUnsupported, 'Unsupported responseJsonSchema'],
    [isExplicitOllamaStructuredUnsupported, 'Unsupported JSON schema'],
  ] as const) {
    const error = { message: refusal }
    assert.equal(classify(JSON.stringify({ error })), true, refusal)
    assert.equal(classify(JSON.stringify({ error, detail: 'Property check only allows text.' })), false, refusal)
  }
})

test('mode lists on properties never expose the challenge or change the next probe', async (t) => {
  resetTransportCapabilityCaches()
  t.after(resetTransportCapabilityCaches)
  const calls: { challenge?: string; prompt: string }[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const { response_format, messages } = JSON.parse(String(init.body))
    const challenge = response_format?.json_schema.schema.properties.check.enum[0]
    calls.push({ challenge, prompt: JSON.stringify(messages) })
    return Response.json({ error: { message: 'Property check in response_format only allows text.' } }, { status: 400 })
  })
  for (let i = 0; i < 2; i++) await assert.rejects(probe(config), /incompatible_schema/)
  assert.equal(calls.length, 2)
  for (const { challenge, prompt } of calls) {
    assert.ok(challenge)
    assert.equal(prompt.includes(challenge), false)
  }
})

test('unrelated output fields and other named models never authorize a prompt-only retry', () => {
  const model = 'team/atlas:7b'
  for (const diagnostic of [
    'response_format is not supported for model other:1b.',
    'response_format is not supported for team/atlas:8b.',
    'output_format is not supported.',
    'output_config is not supported.',
  ]) {
    assert.equal(classifyHttp4xxError(diagnostic, model), null, diagnostic)
    assert.equal(isExplicitOllamaStructuredUnsupported(diagnostic, model), false, diagnostic)
  }
  assert.equal(isExplicitOllamaStructuredUnsupported('Unsupported JSON schema for model other:1b.', model), false)
  assert.equal(isExplicitOllamaStructuredUnsupported('Unsupported JSON schema for model team/atlas:7b.', model), true)
})

test('Ollama schema words in a configured model ID do not hide real validation errors', () => {
  const id = 'custom:default'
  for (const message of [
    'format parameter is not supported for custom:default.more.',
    'format parameter is not supported for custom:default with strict=true.',
    'format parameter is not supported for custom:default. Property check only allows text.',
    'Unsupported JSON schema for custom:default, properties are invalid.',
    'format parameter is not supported for schema-extractor:latest.',
    'format parameter is not supported for default.',
  ]) {
    assert.equal(isExplicitOllamaStructuredUnsupported(message, id), false, message)
  }
  assert.equal(isExplicitOllamaStructuredUnsupported('Unsupported JSON schema for default.', 'default'), false)
})

test('Ollama schema words inside a tagged model ID allow one prompt-only retry and a cached probe', async (t) => {
  resetTransportCapabilityCaches()
  t.after(resetTransportCapabilityCaches)
  const calls: [string, boolean][] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const { model, format, messages } = JSON.parse(String(init.body))
    calls.push([model, format !== undefined])
    if (format !== undefined) {
      return Response.json({ error: 'format parameter is not supported for "' + model + '".' }, { status: 422 })
    }
    const check = /"enum":\["([0-9a-f]+)"\]/.exec(messages[0].content)?.[1]
    return Response.json({
      model, done: true, done_reason: 'stop', prompt_eval_count: 18, eval_count: 9,
      message: { role: 'assistant', content: JSON.stringify({ title: 'Atlante', check }) },
    })
  })
  for (const id of ['custom:default', 'schema-extractor:latest', 'org/properties-v2.1:latest']) {
    assert.equal(isExplicitOllamaStructuredUnsupported('Unsupported JSON schema for model ' + id, id), true, id)
    assert.equal(classifyHttp4xxError('Unsupported response_format for ' + id, id), 'structured_output', id)
    assert.equal(isExplicitOllamaStructuredUnsupported('format parameter unsupported for ' + id + '.', id), true, id)
    const cfg = { ...config, providerId: 'ollama' as const, id, apiKey: undefined }
    await probe(cfg)
    await probe(cfg)
    assert.deepEqual(calls.splice(0), [[id, true], [id, false], [id, false]])
  }
})

test('classifyHttp4xxError distinguishes schema-keyword refusals (quotes, backticks, $ref, required) from genuine top-level format refusals', async (t) => {
  const mkErr = (message: string, param = 'response_format') =>
    JSON.stringify({ error: { param, message } })

  // Schema-keyword & schema-content refusals MUST return null (never prompt-only fallback or cache).
  for (const message of [
    'Unsupported json_schema keyword: enum',
    'Unsupported json_schema keywords: enum, const',
    'Invalid json_schema property: patternProperties',
    'Unsupported json_schema feature: recursion',
    'Disallowed json_schema constraint: minLength',
    'Unsupported json_schema type: null',
    'Unsupported json_schema field: additionalProperties',
    'Unsupported json_schema enum',
    'Invalid response_format: unsupported parameter strict',
    'json_schema does not support string enums',
    'json_schema does not support nullable unions',
    "Invalid schema for response_format 'foo': missing required field",
    'response_format: unsupported schema feature: union types',
    'json_schema does not support the following keywords: enum, const',
    'response_format does not support the following keywords: enum, const',
    'Unsupported JSON Schema keywords: enum, const',
    'The following schema keywords are not supported: enum, const',
    'json_schema does not support the following properties: patternProperties',
    'json_schema does not support these constraints: minLength, maxLength',
    'json_schema does not support certain attributes: examples',
    'json_schema does not support these features: recursion',
    'json_schema does not support union types',
    'Unsupported schema constructs: oneOf, anyOf',
    'The following clauses are not supported: if, then, else',
    'Invalid schema directives: $defs',
    'Schema combinators are not supported',
    'json_schema does not support required',
    'json_schema does not support $ref',
    'json_schema does not support $defs',
    'json_schema does not support `enum`',
    "json_schema does not support 'enum'",
    'json_schema does not support "pattern"',
    'json_schema does not support `format`',
    'json_schema does not support the `enum` keyword',
    'json_schema does not support the `$ref` keyword',
    "json_schema doesn't support the `$defs` keyword",
    "'format' is not supported",
    '$ref is not supported in strict schema',
    '`$defs` is not allowed',
    'Unsupported format: date-time',
  ]) {
    assert.equal(classifyHttp4xxError(mkErr(message)), null, `expected null for: ${message}`)
  }

  // Genuine top-level structured-output refusals MUST return 'structured_output'.
  for (const message of [
    'Unsupported format: json_schema',
    'Unsupported json_schema',
    'Unsupported json_schema format',
    'response_format not supported',
    'json_schema not supported',
    'structured outputs not supported',
    'This parameter is not supported with this model.',
    "Unsupported format: 'json_schema'",
    'Unsupported format: `json_schema`',
    'Unsupported `format`: `json_schema`',
    'Unsupported format: json_object',
    'response_format type json_schema is not supported',
    'does not support response_format',
    "unknown parameter 'response_format'",
    "Only 'text' and 'json_object' are supported",
    "response_format does not support type 'json_schema'",
    "Unknown property 'response_format'",
    "create() got an unexpected keyword argument 'response_format'",
    'json_schema format is not supported',
    'This endpoint does not support format json_schema',
    'Unsupported parameter: response_format json_schema',
  ]) {
    assert.equal(classifyHttp4xxError(mkErr(message)), 'structured_output', `expected structured_output for: ${message}`)
  }

  // Exact Round 12 #7 payload: param "response_format" + code "unsupported_parameter" + "This parameter is not supported with this model."
  assert.equal(
    classifyHttp4xxError(
      JSON.stringify({
        error: {
          param: 'response_format',
          code: 'unsupported_parameter',
          message: 'This parameter is not supported with this model.',
        },
      }),
    ),
    'structured_output',
  )
  // Unrelated param with unsupported_parameter MUST stay null.
  assert.equal(
    classifyHttp4xxError(
      JSON.stringify({
        error: {
          param: 'temperature',
          code: 'unsupported_parameter',
          message: 'This parameter is not supported with this model.',
        },
      }),
    ),
    null,
  )
  // End-to-end probe() succeeds via prompt-only fallback on param "response_format" + code "unsupported_parameter".
  resetTransportCapabilityCaches()
  const paramRefusalBodies: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: any) => {
    const body = JSON.parse(options.body)
    paramRefusalBodies.push(body)
    if (body.response_format) {
      return new Response(
        JSON.stringify({
          error: {
            param: 'response_format',
            code: 'unsupported_parameter',
            message: 'This parameter is not supported with this model.',
          },
        }),
        { status: 400 },
      )
    }
    const checkMatch = /"enum":\["([^"]+)"\]/.exec(body.messages[0].content)
    return Response.json({
      model: body.model,
      choices: [{ message: { content: JSON.stringify({ title: 'Atlante', check: checkMatch?.[1] ?? '' }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 90, completion_tokens: 15 },
    })
  })
  const paramRefusalCfg = {
    ...config,
    providerId: 'openai-compatible' as const,
    id: 'unsupported-param-probe-model',
    baseUrl: 'http://127.0.0.1:19898/v1',
  }
  await probe(paramRefusalCfg)
  assert.equal(paramRefusalBodies.length, 2, 'probe must fall back cleanly to prompt-only on unsupported_parameter')
  assert.ok(paramRefusalBodies[0]!.response_format)
  assert.equal(paramRefusalBodies[1]!.response_format, undefined)
  t.mock.restoreAll()

  // End-to-end HTTP probe + subsequent probe confirms "Unsupported json_schema keyword: enum",
  // "json_schema does not support string enums", and "json_schema does not support the following keywords: enum, const"
  // with param "response_format" NEVER retry prompt-only, NEVER expose hidden challenge, and NEVER poison cache.
  for (const refusalMessage of [
    'Unsupported json_schema keyword: enum',
    'json_schema does not support string enums',
    'json_schema does not support the following keywords: enum, const',
  ]) {
    resetTransportCapabilityCaches()
    const keywordRefusalBodies: Record<string, unknown>[] = []
    t.mock.method(globalThis, 'fetch', async (_url: unknown, options: any) => {
      const body = JSON.parse(options.body)
      keywordRefusalBodies.push(body)
      return new Response(
        JSON.stringify({
          error: {
            message: refusalMessage,
            type: 'invalid_request_error',
            param: 'response_format',
          },
        }),
        { status: 400 },
      )
    })
    const keywordCfg = {
      ...config,
      providerId: 'openai-compatible' as const,
      id: 'keyword-refusal-model',
      baseUrl: 'http://127.0.0.1:19899/v1',
    }
    await assert.rejects(probe(keywordCfg), (err: Error) => err.message === 'incompatible_schema')
    assert.equal(keywordRefusalBodies.length, 1, `probe must NOT retry prompt-only on: ${refusalMessage}`)
    assert.ok(keywordRefusalBodies[0]!.response_format, 'first probe request uses response_format')
    // Subsequent probe & json_schema request must still send response_format (downgrade cache NOT poisoned).
    await assert.rejects(probe(keywordCfg), (err: Error) => err.message === 'incompatible_schema')
    assert.equal(keywordRefusalBodies.length, 2)
    assert.ok(keywordRefusalBodies[1]!.response_format, 'second probe must NOT reuse a cached downgrade')
    await assert.rejects(complete(keywordCfg, request), (err: Error) => err.message === 'incompatible_schema')
    assert.equal(keywordRefusalBodies.length, 3)
    assert.ok(keywordRefusalBodies[2]!.response_format, 'subsequent request must NOT be downgraded to prompt-only')
    t.mock.restoreAll()
  }

  // End-to-end HTTP complete() confirms "Unsupported `format`: `json_schema`" falls back cleanly to prompt-only.
  resetTransportCapabilityCaches()
  const bodies: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: any) => {
    const body = JSON.parse(options.body)
    bodies.push(body)
    if (body.response_format) {
      return new Response(mkErr('Unsupported `format`: `json_schema`'), { status: 400 })
    }
    return Response.json({
      model: body.model,
      choices: [{ message: { content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 90, completion_tokens: 15 },
    })
  })
  const cfg = {
    ...config,
    providerId: 'openai' as const,
    id: 'unsupported-format-fallback-model',
    baseUrl: 'https://api.openai.com/v1',
  }
  const out = await complete(cfg, request)
  assert.equal(out.text, text)
  assert.equal(bodies.length, 2)
  assert.ok(bodies[0]!.response_format)
  assert.equal(bodies[1]!.response_format, undefined)
  resetTransportCapabilityCaches()
})

test('codex transport invokes pre-dispatch verification before thread/start and turn/start and aborts cleanly when revoked', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'free-codex-predispatch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const logFile = join(dir, 'methods.log')
  const scriptFile = join(dir, 'fake-codex.mjs')
  writeFileSync(
    scriptFile,
    `
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const logPath = process.argv[2]
const send = (v) => process.stdout.write(JSON.stringify(v) + '\\n')
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line)
  appendFileSync(logPath, msg.method + '\\n')
  if (msg.method === 'initialize') send({ id: msg.id, result: {} })
  else if (msg.method === 'config/read') send({ id: msg.id, result: { config: { model_provider: 'openai', cli_auth_credentials_store: 'keyring', mcp_servers: {} } } })
  else if (msg.method === 'account/read') send({ id: msg.id, result: { account: { type: 'chatgpt' } } })
  else if (msg.method === 'thread/start') send({ id: msg.id, result: { model: 'gpt-5', modelProvider: 'openai', approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false }, thread: { id: 'th-1', ephemeral: true, modelProvider: 'openai' } } })
  else if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { turn: { id: 'tu-1' } } })
    for (const delta of ['{"title":', '', '"Atlante"}'])
      send({ method: 'item/agentMessage/delta', params: { threadId: 'th-1', turnId: 'tu-1', delta } })
    send({ method: 'item/completed', params: { threadId: 'th-1', turnId: 'tu-1', item: { type: 'agentMessage', text: '{"title":"Atlante"}' } } })
    send({ method: 'thread/tokenUsage/updated', params: { threadId: 'th-1', turnId: 'tu-1', tokenUsage: { total: { inputTokens: 100, outputTokens: 20 } } } })
    send({ method: 'turn/completed', params: { threadId: 'th-1', turnId: 'tu-1', turn: { id: 'tu-1', status: 'completed' } } })
  }
}
`,
  )

  const codexCfg = { ...cli, id: 'gpt-5' }

  // 1. Revoke right before thread/start (2nd verification call: 1=pre-spawn, 2=pre-thread/start).
  writeFileSync(logFile, '')
  let checks = 0
  await assert.rejects(
    complete(codexCfg, request, AbortSignal.timeout(9000), [process.execPath, scriptFile, logFile], async () => {
      checks++
      if (checks === 2) throw Error('connection_changed')
    }),
    (err: Error) => err.message === 'connection_changed',
  )
  const methodsBeforeThread = readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean)
  assert.ok(methodsBeforeThread.includes('account/read'))
  assert.equal(methodsBeforeThread.includes('thread/start'), false, 'revoked Codex MUST NOT receive thread/start')
  assert.equal(methodsBeforeThread.includes('turn/start'), false, 'revoked Codex MUST NOT receive turn/start')

  // 2. Revoke right before turn/start (3rd verification call: 1=pre-spawn, 2=pre-thread/start, 3=pre-turn/start).
  writeFileSync(logFile, '')
  checks = 0
  await assert.rejects(
    complete(codexCfg, request, AbortSignal.timeout(9000), [process.execPath, scriptFile, logFile], async () => {
      checks++
      if (checks === 3) throw Error('connection_changed')
    }),
    (err: Error) => err.message === 'connection_changed',
  )
  const methodsBeforeTurn = readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean)
  assert.ok(methodsBeforeTurn.includes('thread/start'))
  assert.equal(methodsBeforeTurn.includes('turn/start'), false, 'revoked Codex MUST NOT receive turn/start with document content')

  let progress = 0
  const reply = await complete(codexCfg, { ...request, onProviderData: () => { progress++ } },
    AbortSignal.timeout(9000), [process.execPath, scriptFile, logFile])
  assert.equal(reply.text, '{"title":"Atlante"}')
  assert.equal(progress, 3, 'two nonempty answer deltas and the completed message, excluding metadata')
})

test('classifyHttp4xxError rejects sub-parameter/strict complaints even with unsupported_parameter code and accepts response_format field refusals', async (t) => {
  // #9: Sub-parameter / strict complaints MUST classify as null even when param is "response_format" and code is "unsupported_parameter".
  const strictCounterexamples = [
    JSON.stringify({
      error: {
        param: 'response_format',
        code: 'unsupported_parameter',
        message: 'Unsupported parameter: strict',
      },
    }),
    JSON.stringify({
      error: {
        param: 'response_format',
        code: 'unsupported_parameter',
        message: 'Unsupported parameter: response_format.json_schema.strict',
      },
    }),
    JSON.stringify({
      error: {
        param: 'response_format',
        message: 'Unsupported parameter: json_schema.strict',
      },
    }),
    JSON.stringify({
      error: {
        param: 'response_format.json_schema.strict',
        code: 'unsupported_parameter',
        message: 'This parameter is not supported with this model.',
      },
    }),
    JSON.stringify({
      error: {
        param: 'response_format',
        code: 'unsupported_parameter',
        message: "Parameter 'strict' is not supported",
      },
    }),
  ]
  for (const payload of strictCounterexamples) {
    assert.equal(classifyHttp4xxError(payload), null, `expected null for sub-parameter complaint: ${payload}`)
  }

  // #9 end-to-end probe: NEVER retries prompt-only, NEVER leaks hidden probe challenge, NEVER poisons cache.
  resetTransportCapabilityCaches()
  const strictBodies: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: any) => {
    const body = JSON.parse(options.body)
    strictBodies.push(body)
    return new Response(strictCounterexamples[0], { status: 400 })
  })
  const strictCfg = {
    ...config,
    providerId: 'openai-compatible' as const,
    id: 'strict-subparam-model',
    baseUrl: 'http://127.0.0.1:19896/v1',
  }
  await assert.rejects(probe(strictCfg), (err: Error) => err.message === 'incompatible_schema')
  assert.equal(strictBodies.length, 1, 'strict sub-parameter 400 MUST NOT retry prompt-only')
  assert.ok(strictBodies[0]!.response_format)
  // Second probe still sends response_format (capability cache was NOT poisoned).
  await assert.rejects(probe(strictCfg), (err: Error) => err.message === 'incompatible_schema')
  assert.equal(strictBodies.length, 2)
  assert.ok(strictBodies[1]!.response_format)
  t.mock.restoreAll()

  // #10: Genuine top-level mechanism refusals using "field" / "option" / "setting" MUST return 'structured_output'.
  for (const message of [
    'The response_format field is not supported by this model.',
    'The response_format option is not supported for this model.',
    'Unsupported response_format field',
    'response_format setting is not supported',
  ]) {
    assert.equal(
      classifyHttp4xxError(JSON.stringify({ error: { message } })),
      'structured_output',
      `expected structured_output for: ${message}`,
    )
  }

  // #10 end-to-end probe: falls back cleanly to prompt-only on "The response_format field is not supported by this model."
  resetTransportCapabilityCaches()
  const fieldRefusalBodies: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: any) => {
    const body = JSON.parse(options.body)
    fieldRefusalBodies.push(body)
    if (body.response_format) {
      return new Response(
        JSON.stringify({ error: { message: 'The response_format field is not supported by this model.' } }),
        { status: 400 },
      )
    }
    const checkMatch = /"enum":\["([^"]+)"\]/.exec(body.messages[0].content)
    return Response.json({
      model: body.model,
      choices: [{ message: { content: JSON.stringify({ title: 'Atlante', check: checkMatch?.[1] ?? '' }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 90, completion_tokens: 15 },
    })
  })
  const fieldRefusalCfg = {
    ...config,
    providerId: 'openai-compatible' as const,
    id: 'response-format-field-refusal-model',
    baseUrl: 'http://127.0.0.1:19895/v1',
  }
  await probe(fieldRefusalCfg)
  assert.equal(fieldRefusalBodies.length, 2)
  assert.ok(fieldRefusalBodies[0]!.response_format)
  assert.equal(fieldRefusalBodies[1]!.response_format, undefined)
  t.mock.restoreAll()
  resetTransportCapabilityCaches()
})

test('codex transport pins ChatGPT account fingerprint via codexAccountPin and aborts before thread/start when account changes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'free-codex-account-pin-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const accountFile = join(dir, 'account.txt')
  const logFile = join(dir, 'methods.log')
  const scriptFile = join(dir, 'fake-codex-acct.mjs')
  writeFileSync(accountFile, 'alice@example.com')
  writeFileSync(
    scriptFile,
    `
import { appendFileSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const accountPath = process.argv[2]
const logPath = process.argv[3]
const send = (v) => process.stdout.write(JSON.stringify(v) + '\\n')
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line)
  appendFileSync(logPath, msg.method + '\\n')
  if (msg.method === 'initialize') send({ id: msg.id, result: {} })
  else if (msg.method === 'config/read') send({ id: msg.id, result: { config: { model_provider: 'openai', cli_auth_credentials_store: 'keyring', mcp_servers: {} } } })
  else if (msg.method === 'account/read') {
    const email = readFileSync(accountPath, 'utf8').trim()
    send({ id: msg.id, result: { account: { type: 'chatgpt', email } } })
  }
  else if (msg.method === 'thread/start') send({ id: msg.id, result: { model: 'gpt-5', modelProvider: 'openai', approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false }, thread: { id: 'th-1', ephemeral: true, modelProvider: 'openai' } } })
  else if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { turn: { id: 'tu-1' } } })
    send({ method: 'item/completed', params: { threadId: 'th-1', turnId: 'tu-1', item: { type: 'agentMessage', text: '{"title":"Atlante"}' } } })
    send({ method: 'thread/tokenUsage/updated', params: { threadId: 'th-1', turnId: 'tu-1', tokenUsage: { total: { inputTokens: 100, outputTokens: 20 } } } })
    send({ method: 'turn/completed', params: { threadId: 'th-1', turnId: 'tu-1', turn: { id: 'tu-1', status: 'completed' } } })
  }
}
`,
  )

  const pin: { fingerprint?: string } = {}
  const codexCfg = { ...cli, id: 'gpt-5', codexAccountPin: pin }

  // 1. First window under account A succeeds and captures PII-free account fingerprint.
  writeFileSync(logFile, '')
  const out = await complete(codexCfg, request, AbortSignal.timeout(9000), [process.execPath, scriptFile, accountFile, logFile])
  assert.equal(out.text, '{"title":"Atlante"}')
  assert.ok(pin.fingerprint && /^[0-9a-f]{64}$/.test(pin.fingerprint))
  assert.equal(pin.fingerprint.includes('alice'), false)

  // 2. External Codex account switch to account B -> next call aborts with connection_changed BEFORE thread/start & turn/start.
  writeFileSync(accountFile, 'bob@example.com')
  writeFileSync(logFile, '')
  await assert.rejects(
    complete(codexCfg, request, AbortSignal.timeout(9000), [process.execPath, scriptFile, accountFile, logFile]),
    (err: Error) => err.message === 'connection_changed',
  )
  const methodsOnAccountB = readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean)
  assert.ok(methodsOnAccountB.includes('account/read'))
  assert.equal(methodsOnAccountB.includes('thread/start'), false, 'account B MUST NOT receive thread/start')
  assert.equal(methodsOnAccountB.includes('turn/start'), false, 'account B MUST NOT receive turn/start')
})

test('classifyHttp4xxError rejects bracket/type-suffix/verb-param sub-parameter complaints (#13) and accepts bare Unsupported parameter with code (#14)', async (t) => {
  // #13: Nested bracket paths, .type.<subprop>, and "does not support the strict parameter" MUST return null even with param="response_format" & code="unsupported_parameter".
  const nestedCounterexamples = [
    JSON.stringify({
      error: {
        param: 'response_format',
        code: 'unsupported_parameter',
        message: "Unsupported parameter: response_format['json_schema']['strict']",
      },
    }),
    JSON.stringify({
      error: {
        param: 'response_format',
        code: 'unsupported_parameter',
        message: 'Unsupported parameter: response_format.type.strict',
      },
    }),
    JSON.stringify({
      error: {
        param: 'response_format',
        code: 'unsupported_parameter',
        message: 'The model does not support the strict parameter',
      },
    }),
    JSON.stringify({
      error: {
        param: 'response_format',
        code: 'unsupported_parameter',
        message: "The model does not support 'strict' in 'response_format'",
      },
    }),
  ]
  for (const payload of nestedCounterexamples) {
    assert.equal(classifyHttp4xxError(payload), null, `expected null for #13 counterexample: ${payload}`)
  }

  // #13 end-to-end probe: ZERO prompt-only retries and ZERO cache poisoning.
  for (let i = 0; i < nestedCounterexamples.length; i++) {
    resetTransportCapabilityCaches()
    const seenBodies: Record<string, unknown>[] = []
    t.mock.method(globalThis, 'fetch', async (_url: unknown, options: any) => {
      seenBodies.push(JSON.parse(options.body))
      return new Response(nestedCounterexamples[i], { status: 400 })
    })
    const cfg = {
      ...config,
      providerId: 'openai-compatible' as const,
      id: `r14-nested-model-${i}`,
      baseUrl: 'http://127.0.0.1:19894/v1',
    }
    await assert.rejects(probe(cfg), (err: Error) => err.message === 'incompatible_schema')
    assert.equal(seenBodies.length, 1, `counterexample ${i} must NOT retry prompt-only`)
    assert.ok(seenBodies[0]!.response_format)
    t.mock.restoreAll()
  }

  // #14: Bare "Unsupported parameter" with param="response_format" and code="unsupported_parameter" MUST classify as 'structured_output'.
  const bareRefusal = JSON.stringify({
    error: {
      message: 'Unsupported parameter',
      param: 'response_format',
      code: 'unsupported_parameter',
    },
  })
  assert.equal(classifyHttp4xxError(bareRefusal), 'structured_output')

  // #14 end-to-end probe falls back cleanly to prompt-only and succeeds.
  resetTransportCapabilityCaches()
  const fallbackBodies: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: any) => {
    const body = JSON.parse(options.body)
    fallbackBodies.push(body)
    if (body.response_format) {
      return new Response(bareRefusal, { status: 400 })
    }
    const checkMatch = /"enum":\["([^"]+)"\]/.exec(body.messages[0].content)
    return Response.json({
      model: body.model,
      choices: [{ message: { content: JSON.stringify({ title: 'Atlante', check: checkMatch?.[1] ?? '' }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 90, completion_tokens: 15 },
    })
  })
  await probe({
    ...config,
    providerId: 'openai-compatible' as const,
    id: 'r14-bare-unsupported-param-model',
    baseUrl: 'http://127.0.0.1:19893/v1',
  })
  assert.equal(fallbackBodies.length, 2)
  assert.ok(fallbackBodies[0]!.response_format)
  assert.equal(fallbackBodies[1]!.response_format, undefined)
  t.mock.restoreAll()
  resetTransportCapabilityCaches()
})

test('keyless openai-compatible prompt-only JSON replies containing Codex OAuth or basic-auth URLs are rejected (#5)', async (t) => {
  resetTransportCapabilityCaches()
  const keylessCfg = {
    ...config,
    providerId: 'openai-compatible' as const,
    id: 'keyless-auth-url-model',
    baseUrl: 'http://127.0.0.1:19892/v1',
    apiKey: undefined,
  }
  const leaks = [
    JSON.stringify({ title: 'https://auth.openai.com/oauth/authorize?state=leaked' }),
    JSON.stringify({ title: 'https://alice:secret@proxy.example.org/v1' }),
    '{"title":"https:\\/\\/alice:secret@proxy.example.org\\/v1"}',
    '{"title":"https:\\u002f\\u002falice:secret@proxy.example.org\\u002fv1"}',
  ]

  for (const leakedContent of leaks) {
    resetTransportCapabilityCaches()
    t.mock.method(globalThis, 'fetch', async (_url: unknown, options: any) => {
      const body = JSON.parse(options.body)
      if (body.response_format) {
        return new Response(
          JSON.stringify({ error: { message: 'This model does not support response_format.' } }),
          { status: 400 },
        )
      }
      return Response.json({
        model: body.model,
        choices: [{ message: { content: leakedContent }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 90, completion_tokens: 15 },
      })
    })
    await assert.rejects(
      complete(keylessCfg, request),
      (err: Error) => err.message === 'incompatible_schema',
      `keyless reply containing auth URL MUST be rejected: ${leakedContent}`,
    )
    t.mock.restoreAll()
  }
  resetTransportCapabilityCaches()
})

test('classifyHttp4xxError rejects passive-voice strict sub-parameter errors (#10) and accepts trailing period after response_format (#11)', async (t) => {
  // #10: passive-voice "'strict' is not supported in response_format" MUST return null even with unsupported_parameter.
  const passiveStrictPayloads = [
    JSON.stringify({
      error: {
        message: "'strict' is not supported in response_format",
        param: 'response_format',
        code: 'unsupported_parameter',
      },
    }),
    JSON.stringify({
      error: {
        message: "In response_format, 'strict' is not supported",
        param: 'response_format',
        code: 'unsupported_parameter',
      },
    }),
    JSON.stringify({
      error: {
        message: '`strict` is not allowed in response_format',
        param: 'response_format',
        code: 'unsupported_parameter',
      },
    }),
  ]
  for (const payload of passiveStrictPayloads) {
    assert.equal(classifyHttp4xxError(payload), null, `expected null for #10 passive-voice refusal: ${payload}`)
  }

  // Genuine top-level json_schema refusal inside response_format MUST still classify as 'structured_output'.
  assert.equal(
    classifyHttp4xxError(
      JSON.stringify({
        error: {
          message: 'json_schema is not supported in response_format',
          param: 'response_format',
          code: 'unsupported_parameter',
        },
      }),
    ),
    'structured_output',
  )

  // #10 end-to-end probe: sends 1 request, rejects incompatible_schema, does NOT poison cache.
  resetTransportCapabilityCaches()
  const strictBodies: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: any) => {
    strictBodies.push(JSON.parse(options.body))
    return new Response(passiveStrictPayloads[0], { status: 400 })
  })
  const strictCfg = {
    ...config,
    providerId: 'openai-compatible' as const,
    id: 'r15-passive-strict-model',
    baseUrl: 'http://127.0.0.1:19891/v1',
  }
  await assert.rejects(probe(strictCfg), (err: Error) => err.message === 'incompatible_schema')
  assert.equal(strictBodies.length, 1, 'passive-voice strict error MUST NOT retry prompt-only')
  assert.ok(strictBodies[0]!.response_format)
  await assert.rejects(probe(strictCfg), (err: Error) => err.message === 'incompatible_schema')
  assert.equal(strictBodies.length, 2)
  assert.ok(strictBodies[1]!.response_format, 'downgrade cache MUST NOT be poisoned')
  t.mock.restoreAll()

  // #11: Trailing sentence punctuation after response_format ("This model does not support response_format.") MUST NOT be treated as a nested sub-path!
  const trailingPeriodRefusal = JSON.stringify({
    error: {
      message: 'This model does not support response_format.',
      param: 'response_format',
      code: 'unsupported_parameter',
    },
  })
  assert.equal(classifyHttp4xxError(trailingPeriodRefusal), 'structured_output')

  // #11 end-to-end probe succeeds via prompt-only fallback.
  resetTransportCapabilityCaches()
  const periodBodies: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: any) => {
    const body = JSON.parse(options.body)
    periodBodies.push(body)
    if (body.response_format) {
      return new Response(trailingPeriodRefusal, { status: 400 })
    }
    const checkMatch = /"enum":\["([^"]+)"\]/.exec(body.messages[0].content)
    return Response.json({
      model: body.model,
      choices: [{ message: { content: JSON.stringify({ title: 'Atlante', check: checkMatch?.[1] ?? '' }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 90, completion_tokens: 15 },
    })
  })
  await probe({
    ...config,
    providerId: 'openai-compatible' as const,
    id: 'r15-trailing-period-model',
    baseUrl: 'http://127.0.0.1:19890/v1',
  })
  assert.equal(periodBodies.length, 2)
  assert.ok(periodBodies[0]!.response_format)
  assert.equal(periodBodies[1]!.response_format, undefined)
  t.mock.restoreAll()
  resetTransportCapabilityCaches()
})

test('rejectEcho allows legitimate website + email JSON replies without crossing string boundaries (#4) while still rejecting duplicate-key credential leaks', async (t) => {
  resetTransportCapabilityCaches()
  const webAndEmailSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['website', 'email'],
    properties: {
      website: { type: 'string' },
      email: { type: 'string' },
    },
  }
  const webAndEmailReq = {
    ...request,
    schema: webAndEmailSchema,
  }
  const legitimateReply = JSON.stringify({ website: 'https://example.org', email: 'editor@example.org' })

  for (const apiKey of [undefined, 'sk-real-secret-999'] as const) {
    resetTransportCapabilityCaches()
    t.mock.method(globalThis, 'fetch', async (_url: unknown, options: any) => {
      const body = JSON.parse(options.body)
      return Response.json({
        model: body.model,
        choices: [{ message: { content: legitimateReply }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 90, completion_tokens: 15 },
      })
    })
    const out = await complete(
      { ...config, providerId: 'openai-compatible' as const, id: 'r16-legit-json-model', baseUrl: 'http://127.0.0.1:19889/v1', apiKey },
      webAndEmailReq,
    )
    assert.equal(out.text, legitimateReply)
    t.mock.restoreAll()
  }

  // Duplicate-key smuggling MUST still be caught even when the later key overwrites the earlier leaked URL.
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: any) => {
    const body = JSON.parse(options.body)
    return Response.json({
      model: body.model,
      choices: [{ message: { content: '{"website":"https://alice:secret@example.org","website":"https://example.org","email":"editor@example.org"}' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 90, completion_tokens: 15 },
    })
  })
  await assert.rejects(
    complete(
      { ...config, providerId: 'openai-compatible' as const, id: 'r16-dup-key-model', baseUrl: 'http://127.0.0.1:19888/v1', apiKey: undefined },
      webAndEmailReq,
    ),
    (err: Error) => err.message === 'incompatible_schema',
  )
  t.mock.restoreAll()
  resetTransportCapabilityCaches()
})

test('classifyHttp4xxError rejects Round 16 strict sub-parameter refusals (#9) without prompt-only retry or cache poisoning', async (t) => {
  const r16Counterexamples = [
    JSON.stringify({
      error: {
        message: 'response_format: strict is not supported',
        param: 'response_format',
        code: 'unsupported_parameter',
      },
    }),
    JSON.stringify({
      error: {
        message: 'strict is not supported inside response_format',
        param: 'response_format',
        code: 'unsupported_parameter',
      },
    }),
    JSON.stringify({
      error: {
        message: 'The model does not support response_format with strict=true.',
      },
    }),
    JSON.stringify({
      error: {
        message: 'The model does not support response_format with strict mode.',
      },
    }),
    // Round 17 #11 counterexamples:
    JSON.stringify({
      error: {
        message: 'The model does not support response_format when strict=true.',
      },
    }),
    JSON.stringify({
      error: {
        message: 'response_format is not supported with strict=true',
      },
    }),
    JSON.stringify({
      error: {
        message: 'Unsupported response_format parameter: strict',
        param: 'response_format',
        code: 'unsupported_parameter',
      },
    }),
    // Round 18 #7 counterexamples:
    JSON.stringify({
      error: {
        message: 'response_format is not supported for strict=true',
      },
    }),
    JSON.stringify({
      error: {
        message: 'Unsupported response_format: strict=true',
        param: 'response_format',
        code: 'unsupported_parameter',
      },
    }),
    JSON.stringify({
      error: {
        message: 'response_format is not supported when the schema contains anyOf',
      },
    }),
    JSON.stringify({
      error: {
        message: 'response_format is not supported when using strict mode',
      },
    }),
    JSON.stringify({
      error: {
        message: 'response_format is not supported if the schema uses $ref',
      },
    }),
    JSON.stringify({
      error: {
        message: 'response_format is not supported with format=date-time',
      },
    }),
    JSON.stringify({
      error: {
        message: 'Unsupported json_schema: strict=true',
        param: 'response_format',
        code: 'unsupported_parameter',
      },
    }),
    // Round 19 #5 counterexamples:
    JSON.stringify({
      error: {
        message: 'response_format is not supported in strict mode',
      },
    }),
    JSON.stringify({
      error: {
        message: 'Unsupported response_format (strict=true)',
        param: 'response_format',
        code: 'unsupported_parameter',
      },
    }),
    JSON.stringify({
      error: {
        message: 'Unsupported response_format (strict: true)',
        param: 'response_format',
        code: 'unsupported_parameter',
      },
    }),
    JSON.stringify({
      error: {
        message: 'Unsupported response_format (strict mode)',
        param: 'response_format',
        code: 'unsupported_parameter',
      },
    }),
    // Round 20 #4 counterexamples:
    JSON.stringify({
      error: {
        message: 'Unsupported response_format: string enums are not supported',
        param: 'response_format',
        code: 'unsupported_parameter',
      },
    }),
    JSON.stringify({
      error: {
        message: 'response_format is not supported unless strict=false',
        param: 'response_format',
        code: 'unsupported_parameter',
      },
    }),
    JSON.stringify({
      error: {
        message: 'response_format is not supported without strict=false',
      },
    }),
  ]
  for (const payload of r16Counterexamples) {
    assert.equal(classifyHttp4xxError(payload), null, `expected null for R16/R17/R18/R19/R20 refusal: ${payload}`)
  }

  // Genuine top-level mechanism refusals using the same prepositions/prose MUST still classify as 'structured_output'.
  for (const message of [
    'response_format: json_schema is not supported',
    'json_schema is not supported inside response_format',
    'The model does not support response_format with this model.',
    'The model does not support response_format for this model.',
    'Unsupported response_format parameter: json_schema',
    'Unsupported response_format: json_schema',
    'Unsupported response_format: allowed values are text and json_object',
    'Unsupported response_format: expected text or json_object',
    'Unsupported response_format (allowed formats: text or json_object)',
    'Unsupported response_format (formats: text or json_object)',
    'response_format is not supported with this model.',
    'response_format is not supported for this model.',
    'response_format is not supported for json_schema format',
  ]) {
    assert.equal(
      classifyHttp4xxError(JSON.stringify({ error: { message, param: 'response_format', code: 'unsupported_parameter' } })),
      'structured_output',
      `expected structured_output for: ${message}`,
    )
  }

  // Round 19 #4 & Round 20 #5 end-to-end probe(): explicit allowed-values/allowed-formats refusals MUST fall back and pass!
  for (const [idx, refusalMsg] of [
    'Unsupported response_format: allowed values are text and json_object',
    'Unsupported response_format (allowed formats: text or json_object)',
  ].entries()) {
    resetTransportCapabilityCaches()
    const allowedBodies: Record<string, unknown>[] = []
    t.mock.method(globalThis, 'fetch', async (_url: unknown, options: any) => {
      const body = JSON.parse(options.body)
      allowedBodies.push(body)
      if (body.response_format) {
        return new Response(
          JSON.stringify({
            error: {
              message: refusalMsg,
              param: 'response_format',
              code: 'unsupported_parameter',
            },
          }),
          { status: 400 },
        )
      }
      const checkMatch = /"enum":\["([^"]+)"\]/.exec(body.messages[0].content)
      return Response.json({
        model: body.model,
        choices: [{ message: { content: JSON.stringify({ title: 'Atlante', check: checkMatch?.[1] ?? '' }) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 90, completion_tokens: 15 },
      })
    })
    await probe({
      ...config,
      providerId: 'openai-compatible' as const,
      id: `r19-r20-allowed-values-model-${idx}`,
      baseUrl: 'http://127.0.0.1:19886/v1',
    })
    assert.equal(allowedBodies.length, 2, `refusal "${refusalMsg}" MUST trigger prompt-only fallback`)
    assert.ok(allowedBodies[0]!.response_format)
    assert.equal(allowedBodies[1]!.response_format, undefined)
    t.mock.restoreAll()
  }
  resetTransportCapabilityCaches()

  // End-to-end probe() for every R16 counterexample: 1 request, rejects incompatible_schema, never poisons cache.
  for (let i = 0; i < r16Counterexamples.length; i++) {
    resetTransportCapabilityCaches()
    const seen: Record<string, unknown>[] = []
    t.mock.method(globalThis, 'fetch', async (_url: unknown, options: any) => {
      seen.push(JSON.parse(options.body))
      return new Response(r16Counterexamples[i], { status: 400 })
    })
    const cfg = {
      ...config,
      providerId: 'openai-compatible' as const,
      id: `r16-strict-subparam-${i}`,
      baseUrl: 'http://127.0.0.1:19887/v1',
    }
    await assert.rejects(probe(cfg), (err: Error) => err.message === 'incompatible_schema')
    assert.equal(seen.length, 1, `R16 #9 counterexample ${i} MUST NOT retry prompt-only`)
    assert.ok(seen[0]!.response_format)
    await assert.rejects(probe(cfg), (err: Error) => err.message === 'incompatible_schema')
    assert.equal(seen.length, 2)
    assert.ok(seen[1]!.response_format, `R16 #9 counterexample ${i} MUST NOT poison downgrade cache`)
    t.mock.restoreAll()
  }
  resetTransportCapabilityCaches()
})

test('vision multimodal wire payload and truncated text preservation without affecting legacy stages', async t => {
  resetTransportCapabilityCaches()
  const bodies: Record<string, any>[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: any) => {
    bodies.push(JSON.parse(options.body))
    return Response.json({
      model: config.id,
      choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'length' }],
      usage: { prompt_tokens: 107, completion_tokens: 24 },
    })
  })
  const b64 = Buffer.from('fake-png-bytes').toString('base64')
  const legacyCut = await complete(config, request)
  assert.equal(legacyCut.finish, 'length')
  assert.equal(legacyCut.text, '')
  assert.equal(bodies[0]!.messages[1].content, 'Atlante')

  const visionCut = await complete(config, {
    ...request,
    stage: 'vision:extract',
    images: [{ mimeType: 'image/png', base64: b64 }],
  })
  assert.equal(visionCut.finish, 'length')
  assert.equal(visionCut.text, text)
  assert.deepEqual(bodies[1]!.messages[1].content, [
    { type: 'text', text: 'Atlante' },
    { type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } },
  ])
  await assert.rejects(complete(config, { ...request, images: [{ mimeType: 'image/png', base64: b64 }] }), /vision_unsupported/)
  await assert.rejects(complete(config, { ...request, stage: 'vision:extract' }), /vision_unsupported/)
  assert.equal(bodies.length, 2)
  resetTransportCapabilityCaches()
})

for (const providerId of ['anthropic', 'google', 'ollama'] as const) {
  test(providerId + ' sends ordered native images and preserves raw decimals and partial JSON', async t => {
    const images = ['png', 'jpeg'].map(format => ({
      mimeType: 'image/' + format,
      base64: Buffer.from('synthetic image ' + format).toString('base64'),
    }))
    const page = { ...request, stage: 'vision:extract', images }
    const cfg = { ...config, providerId, baseUrl: providerId === 'anthropic' ? 'https://api.anthropic.com/v1'
      : providerId === 'google' ? 'https://generativelanguage.googleapis.com/v1beta' : config.baseUrl }
    const bodies: Record<string, any>[] = []
    const exact = '{"title":1234567890123456789.0123400}'
    const partial = exact.slice(0, -1)
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init: any) => {
      bodies.push(JSON.parse(init.body))
      const cut = bodies.length === 2
      const value = cut ? partial : exact
      if (providerId === 'anthropic') return Response.json({
        content: [{ type: 'text', text: value }], stop_reason: cut ? 'max_tokens' : 'end_turn',
        usage: { input_tokens: 107, output_tokens: 24 },
      })
      if (providerId === 'google') return Response.json({
        candidates: [{ content: { parts: [{ text: value }] }, finishReason: cut ? 'MAX_TOKENS' : 'STOP' }],
        usageMetadata: { promptTokenCount: 107, candidatesTokenCount: 24 },
      })
      return Response.json({
        done: true, done_reason: cut ? 'length' : 'stop', message: { content: value },
        prompt_eval_count: 107, eval_count: 24,
      })
    })
    assert.deepEqual(await complete(cfg, page), { ...reply, text: exact })
    assert.deepEqual(await complete(cfg, page), { ...reply, text: partial, finish: 'length' })
    assert.equal(bodies.length, 2)
    for (const body of bodies) {
      if (providerId === 'anthropic') {
        assert.equal(body.tools, undefined)
        assert.match(body.system, /title/)
        assert.deepEqual(body.messages[0].content, [
          { type: 'text', text: request.user },
          ...images.map(({ mimeType, base64 }) => ({
            type: 'image', source: { type: 'base64', media_type: mimeType, data: base64 },
          })),
        ])
      } else if (providerId === 'google') {
        assert.deepEqual(body.contents[0].parts, [
          { text: request.user },
          ...images.map(({ mimeType, base64 }) => ({ inlineData: { mimeType, data: base64 } })),
        ])
      } else {
        assert.deepEqual(body.messages[1].images, images.map(image => image.base64))
      }
    }
  })
}

test('escaped page data cannot enter a completed or truncated saved reply', async t => {
  const base64 = Buffer.from('synthetic image bytes').toString('base64')
  const escaped = '\\u' + base64.charCodeAt(0).toString(16).padStart(4, '0') + base64.slice(1)
  let cut = false
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    choices: [{ message: { content: '{"title":"' + escaped + (cut ? '' : '"}') }, finish_reason: cut ? 'length' : 'stop' }],
    usage: { prompt_tokens: 107, completion_tokens: 24 },
  }))
  const page = { ...request, stage: 'vision:extract', images: [{ mimeType: 'image/png', base64 }] }
  await assert.rejects(complete(config, page), /incompatible_schema/)
  cut = true
  await assert.rejects(complete(config, page), /incompatible_schema/)
})

test('HTTP discovery blocks explicit text-only routes for PDF pages, isolated by credential and refresh', async t => {
  resetTransportCapabilityCaches()
  t.after(resetTransportCapabilityCaches)
  const metadata = [{ architecture: { input_modalities: ['text'] } }, { capabilities: { vision: false } }, {}]
  let posts = 0
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [{ id: config.id, ...metadata.shift() }] })
    posts++
    return Response.json({
      model: config.id, choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 107, completion_tokens: 24 },
    })
  })
  const pdf = { ...request, stage: 'vision:verification', images: [{ mimeType: 'image/png', base64: 'YWJj' }] }
  await assert.rejects(complete({ ...config, providerId: 'vllm', id: 'NuExtract3' }, pdf), /vision_unsupported/)
  for (let count = 0; count < 2; count++) {
    const found = await probeProviderConnection({ provider: config.providerId, baseUrl: config.baseUrl, apiKey: key })
    assert.deepEqual(found.catalog, [{ id: config.id, label: config.id, images: false }])
    await assert.rejects(complete(config, pdf), /vision_unsupported/)
  }
  assert.equal(posts, 0)
  assert.equal((await complete(config, request)).text, text)
  assert.equal((await complete({ ...config, apiKey: randomUUID() }, pdf)).text, text)
  await listHttpModels({ ...config })
  assert.equal((await complete(config, pdf)).text, text)
  assert.equal(posts, 3)
})
