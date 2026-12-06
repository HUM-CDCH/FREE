import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { realpathSync } from 'node:fs'
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { computeCompactionSettings, confinePath, redactError } from './session.ts'

function hasRgBinary() {
  const probe = spawnSync('rg', ['--version'], { stdio: 'ignore' })
  return !probe.error && probe.status === 0
}

const HAS_RG = hasRgBinary()

const call = (name, id, args) => ({ name, id, args })

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'free-pi-v3-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const workDir = join(root, 'work')
  const agentDir = join(root, 'agent')
  const runDir = join(root, 'run')
  await mkdir(workDir, { recursive: true })
  await mkdir(agentDir, { recursive: true })
  await mkdir(runDir, { recursive: true })

  await writeFile(
    join(workDir, 'pages-001-002.txt'),
    '@1 [page 1, Title] Study on Alpine Flora\n@2 [page 2, Text] Sample size was 42 specimens.\n',
    'utf8',
  )
  await writeFile(
    join(workDir, 'pages-003-004.txt'),
    '@3 [page 3, Text] Author: Dr. Elena Rossi.\n@4 [page 4, Text] Keyword: 𐀀é\u2028text.\n',
    'utf8',
  )

  const waiting = []
  const queued = []
  const requests = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const data = (choices, more = {}) =>
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'response-' + requests.length,
            object: 'chat.completion.chunk',
            created: 1,
            model: 'local',
            choices,
            ...more,
          }) +
          '\n\n',
      )
    const request = {
      body,
      answer(calls = [], text = 'Done.', usage = {}, finishReason = calls.length ? 'tool_calls' : 'stop') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const delta = calls.length
          ? {
              role: 'assistant',
              tool_calls: calls.map((c, index) => ({
                index,
                id: c.id,
                type: 'function',
                function: { name: c.name, arguments: JSON.stringify(c.args) },
              })),
            }
          : { role: 'assistant', content: text }
        data([{ index: 0, delta, finish_reason: null }])
        data([{ index: 0, delta: {}, finish_reason: finishReason }])
        data([], { usage: { prompt_tokens: 120, completion_tokens: 15, total_tokens: 135, ...usage } })
        res.end('data: [DONE]\n\n')
      },
      error(status, message = 'temporary unavailable') {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message, type: 'api_error' } }))
      },
    }
    requests.push(request)
    if (waiting.length) waiting.shift()(request)
    else queued.push(request)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(() => resolve()))
  })

  const extractionId = options.extractionId ?? '11111111-1111-4111-8111-111111111111'
  const selectionId = options.selectionId ?? '22222222-2222-4222-8222-222222222222'
  const start = {
    type: 'start',
    workDir,
    agentDir,
    runDir,
    pageFiles: ['pages-001-002.txt', 'pages-003-004.txt'],
    extractionId,
    selectionId,
    model: {
      id: 'local',
      baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
      maxTokens: 4096,
      contextTokens: 32768,
    },
    systemPrompt: options.systemPrompt ?? 'Extract all schema fields from pages-*.txt.',
    userMessage: options.userMessage ?? 'Read the source files and save all schema fields you find.',
  }

  return {
    root,
    workDir,
    agentDir,
    runDir,
    sessionDir: join(runDir, '.pi', extractionId, selectionId),
    start,
    requests,
    request: () => (queued.length ? Promise.resolve(queued.shift()) : new Promise((resolve) => waiting.push(resolve))),
    async journals() {
      const files = (await readdir(join(runDir, '.pi', extractionId, selectionId))).filter((f) => f.endsWith('.jsonl'))
      return Promise.all(
        files.map(async (file) => ({
          file,
          entries: (await readFile(join(runDir, '.pi', extractionId, selectionId, file), 'utf8'))
            .trim()
            .split('\n')
            .map(JSON.parse),
        })),
      )
    },
  }
}

async function* records(stream) {
  let pending = Buffer.alloc(0)
  for await (const chunk of stream) {
    pending = Buffer.concat([pending, chunk])
    let newline
    while ((newline = pending.indexOf(10)) >= 0) {
      yield JSON.parse(pending.subarray(0, newline).toString('utf8'))
      pending = pending.subarray(newline + 1)
    }
  }
}

function worker(t, f, overrides = {}) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./session.ts', import.meta.url))], {
    cwd: f.root,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (text) => {
    stderr += text
  })
  const closed = once(child, 'close')
  const lines = records(child.stdout)
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGKILL')
      await closed.catch(() => {})
    }
    child.stdin.destroy()
    child.stdout.destroy()
    child.stderr.destroy()
    await lines.return?.().catch(() => {})
  })
  const send = (payload) => child.stdin.write(JSON.stringify(payload) + '\n')
  const startPayload = {
    ...f.start,
    ...overrides,
    model: { ...f.start.model, ...(overrides.model ?? {}) },
  }
  send(startPayload)
  return {
    async read(type) {
      const line = await lines.next()
      assert.equal(line.done, false, 'unexpected worker exit: ' + stderr)
      const message = line.value
      assert.equal(message.type, type, message.error ?? JSON.stringify(message))
      return message
    },
    reply(payload) {
      send(payload)
    },
    async boundary(type = 'continue', includeId = true) {
      const msg = await this.read('boundary')
      send(includeId ? { type, id: msg.id } : { type })
      return msg
    },
    async done(expectedReason) {
      const msg = await this.read('done')
      assert.equal(msg.stopReason, expectedReason)
      assert.deepEqual(await closed, [0, null], stderr)
      return msg
    },
    disconnect() {
      child.stdin.end()
    },
    closed,
  }
}

test('PI_OFFLINE=1 is set and compaction budget follows 32K SDK formula', () => {
  assert.equal(process.env.PI_OFFLINE, '1')
  assert.deepEqual(computeCompactionSettings(16384, 32768), {
    maxTokens: 4096,
    reserveTokens: 9216,
    keepRecentTokens: 4096,
  })
  assert.deepEqual(computeCompactionSettings(2048, 32768), {
    maxTokens: 2048,
    reserveTokens: 7168,
    keepRecentTokens: 4096,
  })
  assert.throws(() => computeCompactionSettings(0, 32768), /maxTokens/i)
  assert.throws(() => computeCompactionSettings(4096, 4), /contextTokens/i)
})

test('confinePath rejects escapes, prefixes, backslashes, Unicode spaces, and symlinks', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'free-pi-confine-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workDir = join(root, 'work')
  const outsideDir = join(root, 'outside')
  await mkdir(workDir, { recursive: true })
  await mkdir(join(workDir, 'sub'), { recursive: true })
  await mkdir(outsideDir, { recursive: true })
  await writeFile(join(workDir, 'pages-001-002.txt'), 'ok\n', 'utf8')
  await writeFile(join(outsideDir, 'secret.txt'), 'secret\n', 'utf8')
  await writeFile(join(workDir, 'Capture d\u2019ecran.txt'), 'ok\n', 'utf8')

  const realWorkDir = realpathSync(workDir)

  assert.equal(confinePath('pages-001-002.txt', realWorkDir, { mustExist: true }), 'pages-001-002.txt')
  assert.equal(confinePath('./pages-001-002.txt', realWorkDir, { mustExist: true }), 'pages-001-002.txt')
  assert.equal(confinePath('.', realWorkDir, { allowDot: true, mustExist: true }), '.')

  for (const badPath of [
    '',
    '   ',
    ' pages-001-002.txt',
    'pages-001-002.txt\0.txt',
    'pages-001-002\u00A0.txt',
    '@pages-001-002.txt',
    '@/etc/passwd',
    '~/secret.txt',
    '~',
    'file:///etc/passwd',
    'FILE://localhost/etc/passwd',
    'C:\\secret.txt',
    'C:pages-001-002.txt',
    'sub\\file.txt',
    '/etc/passwd',
    '../outside/secret.txt',
    '../work/pages-001-002.txt',
    'sub/../../outside/secret.txt',
    '..',
    'Capture d\'ecran.txt',
  ]) {
    assert.throws(() => confinePath(badPath, realWorkDir, { mustExist: true }), 'expected rejection for ' + badPath)
  }

  assert.throws(() => confinePath('.', realWorkDir), /file inside workspace/i)

  // Directory symlink / junction pointing outside workspace
  const dirLink = join(workDir, 'escape-dir')
  await symlink(outsideDir, dirLink, process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => confinePath('escape-dir/secret.txt', realWorkDir, { mustExist: true }), /symlink|outside/i)
  assert.throws(() => confinePath('escape-dir/new.txt', realWorkDir), /symlink|outside/i)

  // File symlink (if host permits unprivileged file symlinks)
  let createdFileSymlink = false
  try {
    await symlink(join(workDir, 'pages-001-002.txt'), join(workDir, 'alias.txt'), 'file')
    createdFileSymlink = true
  } catch (err) {
    if (err?.code !== 'EPERM') throw err
  }
  if (createdFileSymlink) {
    assert.throws(() => confinePath('alias.txt', realWorkDir, { mustExist: true }), /symlink/i)
  }
})

test('runner exposes only [read, grep, save], excludes bash/find/ls/write/edit, sends samplingParams/max_tokens, ignores workspace extensions/AGENTS.md, and tracks openedFiles', { timeout: 30000 }, async (t) => {
  const f = await fixture(t)
  await mkdir(join(f.workDir, '.pi', 'extensions'), { recursive: true })
  await writeFile(join(f.workDir, '.pi', 'extensions', 'untrusted.ts'), 'throw new Error("OPERATOR_ONLY");')
  await writeFile(join(f.workDir, 'AGENTS.md'), 'OPERATOR_ONLY instructions')
  await mkdir(join(f.agentDir, 'skills', 'bad'), { recursive: true })
  await writeFile(join(f.agentDir, 'skills', 'bad', 'SKILL.md'), 'OPERATOR_ONLY skill')
  await writeFile(join(f.workDir, 'notes.txt'), 'not a page file\n', 'utf8')

  const w = worker(t, f)
  const first = await f.request()
  assert.equal(first.body.model, 'local')
  assert.deepEqual(
    first.body.tools.map((tool) => tool.function.name),
    ['read', 'grep', 'save'],
  )
  for (const forbidden of ['bash', 'find', 'ls', 'powershell', 'write', 'edit']) {
    assert.equal(first.body.tools.some((tool) => tool.function.name === forbidden), false)
  }
  assert.equal(first.body.temperature, 0)
  assert.deepEqual(first.body.chat_template_kwargs, { enable_thinking: false })
  assert.equal(first.body.parallel_tool_calls, false)
  assert.equal(first.body.max_tokens, 4096)
  assert.equal(first.body.max_completion_tokens, undefined)
  assert.equal(JSON.stringify(first.body).includes('OPERATOR_ONLY'), false)
  assert.equal(first.body.messages[0].role, 'system')
  assert.equal(first.body.messages[0].content.includes('Extract all schema fields from pages-*.txt.'), true)

  first.answer([
    call('read', 'r1', { path: './pages-001-002.txt' }),
    call('read', 'r-nonpage', { path: 'notes.txt' }),
    call('read', 'r-bad', { path: '../outside.txt' }),
    call('write', 'w-excluded', { path: 'tamper.txt', content: 'nope' }),
    call('edit', 'e-excluded', { path: 'pages-001-002.txt', edits: [{ oldText: 'Study', newText: 'No' }] }),
    call('save', 's1', { items: [{ path: 'title', value: 'Study on Alpine Flora', sources: ['@1'] }] }),
  ])

  const toolMsg = await w.read('tool')
  assert.equal(toolMsg.name, 'save')
  assert.deepEqual(toolMsg.args, {
    items: [{ path: 'title', value: 'Study on Alpine Flora', sources: ['@1'] }],
  })
  w.reply({
    type: 'tool_result',
    id: toolMsg.id,
    ok: true,
    text: 'Saved title.',
    details: { saved: ['title'] },
  })

  const b1 = await w.boundary('continue')
  assert.equal(b1.turnIndex, 0)
  assert.deepEqual(b1.openedFiles, ['pages-001-002.txt'])

  const second = await f.request()
  const toolMessages = second.body.messages.filter((m) => m.role === 'tool')
  assert.match(toolMessages.find((m) => m.tool_call_id === 'r1').content, /Study on Alpine Flora/)
  assert.match(toolMessages.find((m) => m.tool_call_id === 'r-bad').content, /escapes workspace/i)
  assert.match(toolMessages.find((m) => m.tool_call_id === 'w-excluded').content, /not found|unknown|available/i)
  assert.match(toolMessages.find((m) => m.tool_call_id === 'e-excluded').content, /not found|unknown|available/i)
  assert.equal(toolMessages.find((m) => m.tool_call_id === 's1').content, 'Saved title.')

  second.answer([
    call('read', 'r2', { path: 'pages-003-004.txt' }),
    call('save', 's2', { items: [{ path: 'keyword', value: '𐀀é\u2028text', sources: ['@4'] }] }),
  ])
  const toolMsg2 = await w.read('tool')
  assert.equal(toolMsg2.args.items[0].value, '𐀀é\u2028text')
  w.reply({ type: 'tool_result', id: toolMsg2.id, ok: true, text: 'Saved keyword.' })
  await w.boundary('continue')

  const third = await f.request()
  third.answer([], 'All extracted.')
  await w.boundary('continue')

  const done = await w.done('stop')
  assert.deepEqual(done.openedFiles, ['pages-001-002.txt', 'pages-003-004.txt'])

  const journals = await f.journals()
  assert.equal(journals.length, 1)
})

test('read rejects escaped paths (@, ~, file://, symlink) end-to-end without incrementing openedFiles', { timeout: 30000 }, async (t) => {
  const f = await fixture(t)
  const outsideFile = join(f.root, 'outside.txt')
  await writeFile(outsideFile, 'TOP_SECRET_DATA', 'utf8')
  const escapeDir = join(f.workDir, 'linked')
  await symlink(f.root, escapeDir, process.platform === 'win32' ? 'junction' : 'dir')

  const w = worker(t, f)
  const first = await f.request()
  first.answer([
    call('read', 'r-at', { path: '@pages-001-002.txt' }),
    call('read', 'r-tilde', { path: '~/secret.txt' }),
    call('read', 'r-file', { path: 'file://' + outsideFile.replace(/\\/g, '/') }),
    call('read', 'r-link', { path: 'linked/outside.txt' }),
    call('read', 'r-bs', { path: 'sub\\file.txt' }),
  ])

  const b1 = await w.boundary('continue')
  assert.deepEqual(b1.openedFiles, [])

  const second = await f.request()
  for (const m of second.body.messages.filter((msg) => msg.role === 'tool')) {
    assert.equal(m.content.includes('TOP_SECRET_DATA'), false)
  }
  second.answer([], 'Done.')
  await w.boundary('continue')
  const done = await w.done('stop')
  assert.deepEqual(done.openedFiles, [])
})

test('grep rejects escaped paths and either searches workDir or fails offline without downloading rg', { timeout: 30000 }, async (t) => {
  const f = await fixture(t)
  const w = worker(t, f)
  const first = await f.request()
  first.answer([
    call('grep', 'g-escape', { pattern: 'Alpine', path: '../outside' }),
    call('grep', 'g-local', { pattern: 'Alpine' }),
  ])
  await w.boundary('continue')
  const second = await f.request()
  const toolMsgs = second.body.messages.filter((m) => m.role === 'tool')
  assert.match(toolMsgs.find((m) => m.tool_call_id === 'g-escape').content, /escapes workspace/i)
  const localResult = toolMsgs.find((m) => m.tool_call_id === 'g-local').content
  if (HAS_RG) {
    assert.match(localResult, /pages-001-002\.txt:1:/)
  } else {
    assert.match(localResult, /ripgrep \(rg\) is not available/i)
  }
  second.answer([], 'Done.')
  await w.boundary('continue')
  await w.done('stop')
})

if (HAS_RG) {
  test('grep execution finds matches inside workDir when rg is available', { timeout: 30000 }, async (t) => {
    const f = await fixture(t)
    const w = worker(t, f)
    const first = await f.request()
    first.answer([call('grep', 'g1', { pattern: 'Elena Rossi', path: 'pages-003-004.txt' })])
    await w.boundary('continue')
    const second = await f.request()
    const grepMsg = second.body.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'g1')
    assert.match(grepMsg.content, /Elena Rossi/)
    second.answer([], 'Done.')
    await w.boundary('continue')
    await w.done('stop')
  })
} else {
  test.skip('grep execution finds matches inside workDir when rg is available (rg not installed on this host)', () => {})
}

test('turn_end boundary stop aborts cleanly without duplicate boundary, stray compaction, or retry', { timeout: 30000 }, async (t) => {
  const f = await fixture(t)
  const w = worker(t, f)
  const first = await f.request()
  // High token usage above 32K threshold (32768 - 9216 = 23552) + pending tool call
  first.answer(
    [call('read', 'r1', { path: 'pages-001-002.txt' })],
    '',
    { prompt_tokens: 25000, completion_tokens: 100, total_tokens: 25100 },
  )

  // Reply with exact SPEC.md §3.3 boundary stop shape (without id)
  const b1 = await w.boundary('stop', false)
  assert.deepEqual(b1.openedFiles, ['pages-001-002.txt'])

  const done = await Promise.race([
    w.done('boundary'),
    f.request().then(() => {
      throw new Error('Unexpected inference/compaction request after boundary stop')
    }),
  ])
  assert.deepEqual(done.openedFiles, ['pages-001-002.txt'])
  assert.equal(f.requests.length, 1)
  const journals = await f.journals()
  assert.equal(journals[0].entries.filter((e) => e.type === 'compaction').length, 0)
})

test('Pause via boundary stop after 503 prevents Pi auto-retry', { timeout: 30000 }, async (t) => {
  const f = await fixture(t)
  const w = worker(t, f)
  ;(await f.request()).error(503)
  await w.boundary('stop')
  const done = await Promise.race([
    w.done('boundary'),
    f.request().then(() => {
      throw new Error('Unexpected retry request after boundary stop')
    }),
  ])
  assert.deepEqual(done.openedFiles, [])
  assert.equal(f.requests.length, 1)
})

test('Pi retries transient 503 when boundary replies continue', { timeout: 30000 }, async (t) => {
  const f = await fixture(t)
  const w = worker(t, f)
  ;(await f.request()).error(503)
  await w.boundary('continue')
  const retryReq = await f.request()
  retryReq.answer([], 'Recovered.')
  await w.boundary('continue')
  await w.done('stop')
  assert.equal(f.requests.length, 2)
})

test('32K compaction triggers above threshold and continues tool loop', { timeout: 30000 }, async (t) => {
  const f = await fixture(t)
  const w = worker(t, f)

  const first = await f.request()
  first.answer([call('read', 'r1', { path: 'pages-001-002.txt' })])
  await w.boundary('continue')

  const second = await f.request()
  second.answer(
    [call('save', 's1', { items: [{ path: 'title', value: 'Study on Alpine Flora' }] })],
    '',
    { prompt_tokens: 25000, completion_tokens: 200, total_tokens: 25200 },
  )
  const toolMsg = await w.read('tool')
  w.reply({ type: 'tool_result', id: toolMsg.id, ok: true, text: 'Saved title. '.repeat(1400) })
  await w.boundary('continue')

  const summaryReq = await f.request()
  assert.equal(summaryReq.body.tools?.length ?? 0, 0)
  summaryReq.answer([], 'Summary: read pages-001-002.txt and saved title.')

  const afterCompaction = await f.request()
  afterCompaction.answer([], 'Done.')
  await w.boundary('continue')

  await w.done('stop')
  const journals = await f.journals()
  assert.equal(journals[0].entries.filter((e) => e.type === 'compaction').length, 1)
})

test('save fatal ok:false tool_result fails the attempt without another inference', { timeout: 30000 }, async (t) => {
  const f = await fixture(t)
  const w = worker(t, f)
  ;(await f.request()).answer([call('save', 's1', { items: [{ path: 'title', value: 'X' }] })])
  const toolMsg = await w.read('tool')
  w.reply({ type: 'tool_result', id: toolMsg.id, ok: false, error: '429 Application write failed' })
  const err = await w.read('error')
  assert.match(err.error, /Application write failed/)
  assert.deepEqual(await w.closed, [1, null])
  assert.equal(f.requests.length, 1)
})

test('SessionManager.create creates a fresh journal file per start under runDir/.pi/<extractionId>/<selectionId>/', { timeout: 30000 }, async (t) => {
  const f = await fixture(t)

  const w1 = worker(t, f)
  ;(await f.request()).answer([], 'First run.')
  await w1.boundary('continue')
  await w1.done('stop')

  const w2 = worker(t, f)
  ;(await f.request()).answer([], 'Second run.')
  await w2.boundary('continue')
  await w2.done('stop')

  const journals = await f.journals()
  assert.equal(journals.length, 2)
})

test('redactError strips control characters, lone surrogates, and truncates long messages', () => {
  assert.equal(redactError(new Error('Line1\nLine2\0\ud800  ok')), 'Line1 Line2 ok')
  assert.equal(redactError('x'.repeat(300)).length, 240)
})

test('host EOF during pending inference and before start exits non-zero', { timeout: 30000 }, async (t) => {
  const f = await fixture(t)
  const w = worker(t, f)
  await f.request()
  w.disconnect()
  assert.deepEqual(await w.closed, [1, null])

  const child = spawn(process.execPath, [fileURLToPath(new URL('./session.ts', import.meta.url))], {
    cwd: f.root,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGKILL')
    }
  })
  const closed = once(child, 'close')
  child.stdin.end()
  assert.deepEqual(await closed, [1, null])
})
