import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const tools = ['propose', 'finish'].map((name) => ({
  name,
  description: name,
  parameters: {
    type: 'object',
    properties: { value: { type: 'string' } },
    required: ['value'],
    additionalProperties: false,
  },
}))
const feedback = (text, finished = false) => ({
  content: [{ type: 'text', text }],
  details: { finished },
})
const call = (name, id, args = { value: '𐀀é\u2028text' }) => ({ name, id, args })

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'free-pi-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const waiting = []
  const queued = []
  const requests = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const request = {
      body,
      answer(calls = [], text = 'Done', usage = {}) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const delta = calls.length
          ? { role: 'assistant', tool_calls: calls.map((c, index) => ({
              index, id: c.id, type: 'function',
              function: { name: c.name, arguments: JSON.stringify(c.args) },
            })) }
          : { role: 'assistant', content: text }
        const data = (choices, more = {}) => res.write('data: ' + JSON.stringify({
          id: 'response-' + requests.length,
          object: 'chat.completion.chunk',
          created: 1,
          model: 'local',
          choices,
          ...more,
        }) + '\n\n')
        data([{ index: 0, delta, finish_reason: null }])
        data([{ index: 0, delta: {}, finish_reason: calls.length ? 'tool_calls' : 'stop' }])
        data([], { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, ...usage } })
        res.end('data: [DONE]\n\n')
      },
      error(status) {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'temporary unavailable', type: 'api_error' } }))
      },
    }
    requests.push(request)
    if (waiting.length) waiting.shift()(request)
    else queued.push(request)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const start = {
    type: 'start',
    instructions: 'Extract values with propose; call finish alone after all values are saved.',
    prompt: 'Read the source. Saved values are authoritative; resume unfinished work.',
    model: {
      id: 'local', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
      contextWindow: 65536, maxTokens: 512, timeoutMs: 2000,
    },
    tools,
    sessionPath: join(directory, 'session', 'selection.jsonl'),
  }
  return {
    directory, start, requests,
    request: () => queued.length ? Promise.resolve(queued.shift()) : new Promise((resolve) => waiting.push(resolve)),
    journal: async () => (await readFile(start.sessionPath, 'utf8')).trim().split('\n').map(JSON.parse),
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

function worker(t, fixture, overrides = {}) {
  const child = spawn(process.execPath, [new URL('./runner.ts', import.meta.url).pathname], {
    cwd: fixture.directory,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (text) => { stderr += text })
  const closed = once(child, 'close')
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL') })
  const lines = records(child.stdout)
  const send = (payload) => child.stdin.write(JSON.stringify(payload) + '\n')
  send({ ...fixture.start, ...overrides })
  return {
    async read(type) {
      const line = await lines.next()
      assert.equal(line.done, false, 'unexpected worker exit: ' + stderr)
      const message = line.value
      assert.equal(message.type, type, message.error)
      return message
    },
    reply(message, result) { send({ id: message.id, result }) },
    fail(message) { send({ id: message.id, error: '429 Application write failed' }) },
    async boundary(stop = false, guidance) { this.reply(await this.read('boundary'), { stop, guidance }) },
    async done(reason) {
      assert.equal((await this.read('done')).stopReason, reason)
      assert.deepEqual(await closed, [0, null], stderr)
    },
    async kill() {
      child.kill('SIGKILL')
      assert.deepEqual(await closed, [null, 'SIGKILL'])
    },
    disconnect() { child.stdin.end() },
    closed,
  }
}

test('native provider keeps one session across turns and exposes only FREE tools and instructions', { timeout: 20000 }, async (t) => {
  const f = await fixture(t)
  await mkdir(join(f.directory, '.pi', 'extensions'), { recursive: true })
  await writeFile(join(f.directory, '.pi', 'extensions', 'untrusted.ts'), 'throw new Error("OPERATOR_ONLY");')
  await writeFile(join(f.directory, 'AGENTS.md'), 'OPERATOR_ONLY instructions')
  const w = worker(t, f)
  await w.boundary(false, 'Current example: a date is written day-month-year.')
  const first = await f.request()
  assert.equal(first.body.model, 'local')
  assert.deepEqual(first.body.tools.map((tool) => tool.function.name), ['propose', 'finish'])
  assert.equal(JSON.stringify(first.body).includes('OPERATOR_ONLY'), false)
  assert.match(JSON.stringify(first.body.messages), /Current example/)
  first.answer([call('propose', 'first'), call('propose', 'second')])
  const firstTool = await w.read('tool')
  assert.equal(firstTool.toolCallId, 'first')
  assert.equal(firstTool.args.value, '𐀀é\u2028text')
  w.reply(firstTool, feedback('canonical first'))
  const secondTool = await w.read('tool')
  assert.equal(secondTool.toolCallId, 'second')
  w.reply(secondTool, feedback('canonical second'))
  await w.boundary(false, '')
  const next = await f.request()
  assert.deepEqual(next.body.messages.filter((m) => m.role === 'tool').map((m) => m.content), ['canonical first', 'canonical second'])
  assert.match(JSON.stringify(next.body.messages), /No current researcher guidance/)
  next.answer([call('finish', 'finish')])
  w.reply(await w.read('tool'), feedback('saved', true))
  await w.boundary()
  await w.done('finish')
  assert.equal(f.requests.length, 2)
  assert.equal((await f.journal()).filter((e) => e.message?.role === 'assistant').length, 2)
})

test('a pending control intent starts no inference', { timeout: 10000 }, async (t) => {
  const f = await fixture(t)
  const w = worker(t, f)
  await w.boundary(true)
  await w.done('boundary')
  assert.equal(f.requests.length, 0)
})

test('Pause drains the admitted turn and every tool before preventing the next request', { timeout: 15000 }, async (t) => {
  const f = await fixture(t)
  const w = worker(t, f)
  await w.boundary()
  const request = await f.request()
  // The host records Pause while inference is in progress, then lets it finish.
  request.answer([call('propose', 'a'), call('propose', 'b')])
  const saved = []
  for (const id of ['a', 'b']) {
    const operation = await w.read('tool')
    saved.push(operation.toolCallId)
    assert.equal(operation.toolCallId, id)
    w.reply(operation, feedback('saved ' + id))
  }
  await w.boundary(true)
  await w.done('boundary')
  assert.deepEqual(saved, ['a', 'b'])
  assert.equal(f.requests.length, 1)
  assert.equal((await f.journal()).filter((e) => e.message?.role === 'toolResult').length, 2)
})

for (const savedBeforeCrash of [false, true]) {
  test('native resume repairs an orphan tool call ' + (savedBeforeCrash ? 'after' : 'before') + ' application save', { timeout: 25000 }, async (t) => {
    const f = await fixture(t)
    const original = worker(t, f)
    await original.boundary()
    ;(await f.request()).answer([call('propose', 'interrupted')])
    const pending = await original.read('tool')
    const values = new Set(savedBeforeCrash ? [pending.args.value] : [])
    await original.kill() // No tool result reaches the native Pi journal.
    const resumed = worker(t, f)
    await resumed.boundary()
    const replay = await f.request()
    assert.equal(replay.body.messages.at(-1).role, 'user')
    const orphan = replay.body.messages.find((m) => m.tool_call_id === 'interrupted')
    assert.match(orphan.content, /No result provided/)
    replay.answer([call('propose', 'new-inference-id')])
    const repeated = await resumed.read('tool')
    assert.notEqual(repeated.toolCallId, pending.toolCallId)
    values.add(repeated.args.value) // Application identity, not an inference ID.
    resumed.reply(repeated, feedback('canonical saved value'))
    await resumed.boundary()
    ;(await f.request()).answer([call('finish', 'finished')])
    resumed.reply(await resumed.read('tool'), feedback('saved', true))
    await resumed.boundary()
    await resumed.done('finish')
    assert.equal(values.size, 1)
    assert.equal((await f.journal()).filter((e) => e.message?.role === 'user').length, 2)
  })
}

test('Pi refuses invalid arguments and reports the failed proposal before the next turn', { timeout: 15000 }, async (t) => {
  const f = await fixture(t)
  const w = worker(t, f)
  await w.boundary()
  ;(await f.request()).answer([
    call('propose', 'bad', { missing: true }),
    call('bash', 'unknown', { command: 'touch forbidden' }),
  ])
  const rejection = await w.read('tool')
  assert.equal(rejection.name, 'propose')
  assert.equal(rejection.error, 'Pi rejected tool arguments')
  assert.deepEqual(rejection.args, { missing: true })
  w.reply(rejection, feedback('Rejection saved; no value was published.'))
  await w.boundary() // The unknown shell tool is never dispatched.
  const next = await f.request()
  const errors = next.body.messages.filter((m) => m.role === 'tool')
  assert.equal(errors.length, 2)
  assert.match(errors[0].content, /valid|required|value/i)
  assert.match(errors[1].content, /not found|unknown|available/i)
  next.answer([], 'No proposal was saved.')
  await w.boundary()
  await w.done('stop')
})

test('a same-batch finish sees native proposal rejection before it can declare absence', { timeout: 15000 }, async (t) => {
  const f = await fixture(t)
  const w = worker(t, f)
  await w.boundary()
  ;(await f.request()).answer([call('propose', 'invalid', {}), call('finish', 'too-early')])
  const rejection = await w.read('tool')
  assert.equal(rejection.toolCallId, 'invalid')
  assert.equal(rejection.error, 'Pi rejected tool arguments')
  w.reply(rejection, feedback('Proposal failed.'))
  const prematureFinish = await w.read('tool')
  assert.equal(prematureFinish.name, 'finish')
  w.reply(prematureFinish, feedback('Repair the failed proposal before declaring completeness.'))
  await w.boundary()
  ;(await f.request()).answer([call('propose', 'repaired'), call('finish', 'done')])
  const repair = await w.read('tool')
  assert.equal(repair.toolCallId, 'repaired')
  assert.equal(repair.error, undefined)
  w.reply(repair, feedback('Saved and repaired.'))
  w.reply(await w.read('tool'), feedback('Complete.', true))
  await w.boundary()
  await w.done('finish')
})

test('an application transport failure fails the attempt without another inference', { timeout: 15000 }, async (t) => {
  const f = await fixture(t)
  const w = worker(t, f)
  await w.boundary()
  ;(await f.request()).answer([call('propose', 'one')])
  w.fail(await w.read('tool'))
  assert.match((await w.read('error')).error, /Application write failed/)
  assert.deepEqual(await w.closed, [1, null])
  assert.equal(f.requests.length, 1)
})

test('native Pi retries a transient provider failure without a host inference protocol', { timeout: 20000 }, async (t) => {
  const f = await fixture(t)
  const w = worker(t, f)
  await w.boundary()
  ;(await f.request()).error(503)
  await w.boundary()
  ;(await f.request()).answer([call('finish', 'finish')])
  w.reply(await w.read('tool'), feedback('saved', true))
  await w.boundary()
  await w.done('finish')
  assert.equal(f.requests.length, 2)
})

test('Pause after a transient provider failure prevents native retry', { timeout: 15000 }, async (t) => {
  const f = await fixture(t)
  const w = worker(t, f)
  await w.boundary()
  ;(await f.request()).error(503)
  await w.boundary(true)
  await w.done('boundary')
  assert.equal(f.requests.length, 1)
})

test('native compaction preserves a persistent session and continues its tool loop', { timeout: 20000 }, async (t) => {
  const f = await fixture(t)
  const w = worker(t, f, { model: { ...f.start.model, contextWindow: 2048, maxTokens: 256 } })
  await w.boundary()
  ;(await f.request()).answer([call('propose', 'first')])
  w.reply(await w.read('tool'), feedback('Saved the first field. '.repeat(160)))
  await w.boundary()
  ;(await f.request()).answer([call('propose', 'second')], '', { prompt_tokens: 1900, total_tokens: 1910 })
  w.reply(await w.read('tool'), feedback('Saved the second field.'))
  await w.boundary()
  const summary = await f.request()
  assert.equal(summary.body.tools?.length ?? 0, 0)
  summary.answer([], 'Both fields are saved. Continue with finish.')
  ;(await f.request()).answer([call('finish', 'finish')])
  w.reply(await w.read('tool'), feedback('saved', true))
  await w.boundary()
  await w.done('finish')
  assert.equal((await f.journal()).filter((e) => e.type === 'compaction').length, 1)
})

test('host EOF ends the worker during pending inference without leaving an orphan session writer', { timeout: 15000 }, async (t) => {
  const f = await fixture(t)
  const w = worker(t, f, { model: { ...f.start.model, timeoutMs: 20000 } })
  await w.boundary()
  await f.request() // Keep the provider pending longer than this test's entire deadline.
  w.disconnect()
  assert.deepEqual(await w.closed, [1, null])
  assert.equal(f.requests.length, 1)
})
