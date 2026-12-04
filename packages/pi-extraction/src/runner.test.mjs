import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { test } from 'node:test'

const start = {
  type: 'start',
  sessionId: 'article-42',
  instructions: 'Extract from the canonical source.',
  prompt: 'Read the article and propose its values.',
  model: { id: 'local', contextWindow: 65536, maxTokens: 512 },
  tools: ['propose', 'finish'].map((name) => ({
    name,
    description: name,
    parameters: {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
    },
  })),
}

function assistant(names) {
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  return {
    api: 'free-capture',
    provider: 'free',
    model: 'local',
    timestamp: 100,
    role: 'assistant',
    stopReason: names.length ? 'toolUse' : 'stop',
    content: names.length
      ? names.map((name, i) => ({
          type: 'toolCall',
          name,
          id: name + i,
          arguments: { value: '𐀀é' },
        }))
      : [{ type: 'text', text: 'Summary of committed proposals.' }],
    usage: { ...tokens, totalTokens: 0, cost: { ...tokens, total: 0 } },
  }
}

function worker(t, overrides = {}) {
  const child = spawn(
    process.execPath,
    [new URL('./runner.ts', import.meta.url).pathname],
    {
      stdio: ['pipe', 'pipe', 'inherit'],
    },
  )
  const closed = once(child, 'close')
  t.after(() => child.kill('SIGKILL'))
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const send = (payload) => child.stdin.write(JSON.stringify(payload) + '\n')
  send({ ...start, ...overrides })
  return {
    async read(type) {
      const line = await lines.next()
      assert.equal(line.done, false, 'unexpected worker exit')
      const message = JSON.parse(line.value)
      assert.equal(message.type, type, message.error)
      return message
    },
    reply(message, result) {
      send({ id: message.id, result })
    },
    async checkpoint() {
      const checkpoint = await this.read('checkpoint')
      this.reply(checkpoint, null)
      return checkpoint.entries
    },
    async kill() {
      child.kill('SIGKILL')
      assert.deepEqual(await closed, [null, 'SIGKILL'])
    },
  }
}

const feedback = (text, finished = false) => ({
  content: [{ type: 'text', text }],
  details: { finished },
})

test('restarts at committed response and mid-batch with the same request and tool call ids', async (t) => {
  const original = worker(t)
  const entries = await original.checkpoint()
  const first = await original.read('generate')
  const response = assistant(['propose', 'propose'])
  assert.deepEqual(
    first.request.tools.map((tool) => tool.function.name),
    ['propose', 'finish'],
  )
  await original.kill() // Host committed response, Pi never received it.

  const partial = worker(t, { entries })
  assert.deepEqual(await partial.checkpoint(), entries)
  const replay = await partial.read('generate')
  assert.deepEqual(replay.request, first.request)
  partial.reply(replay, response)
  const mutation = await partial.read('tool')
  // The host committed this mutation but its reply never reached Pi.
  const mutations = new Map([
    [mutation.toolCallId, feedback('canonical anchor')],
  ])
  await partial.kill()

  const resumed = worker(t, { entries })
  assert.deepEqual(await resumed.checkpoint(), entries)
  const replayAgain = await resumed.read('generate')
  resumed.reply(replayAgain, response)
  const repeated = await resumed.read('tool')
  assert.equal(repeated.toolCallId, mutation.toolCallId)
  resumed.reply(repeated, mutations.get(repeated.toolCallId))
  const pending = await resumed.read('tool')
  assert.equal(mutations.has(pending.toolCallId), false)
  mutations.set(pending.toolCallId, feedback('second canonical anchor'))
  resumed.reply(pending, mutations.get(pending.toolCallId))
  const next = await resumed.checkpoint()
  assert.deepEqual(next.slice(0, entries.length), entries)
  const finishing = await resumed.read('generate')
  assert.deepEqual(
    finishing.request.messages
      .filter((msg) => msg.role === 'tool')
      .map((msg) => msg.tool_call_id),
    [repeated.toolCallId, pending.toolCallId],
  )
  resumed.reply(finishing, assistant(['finish']))
  resumed.reply(await resumed.read('tool'), feedback('accepted', true))
  const terminal = await resumed.checkpoint()
  assert.equal((await resumed.read('done')).stopReason, 'finish')
  const done = worker(t, { entries: terminal })
  assert.equal((await done.read('done')).stopReason, 'finish')
})

test('replays a committed compaction and resumes the projected request without compacting again', async (t) => {
  const before = worker(t)
  await before.checkpoint()
  before.reply(await before.read('generate'), assistant(['propose']))
  before.reply(await before.read('tool'), feedback('passage '.repeat(11000)))
  const entries = await before.checkpoint()
  await before.kill()

  const interrupted = worker(t, { entries, compact: true })
  assert.deepEqual(await interrupted.checkpoint(), entries)
  const request = await interrupted.read('generate')
  assert.equal(request.purpose, 'compaction')
  assert.equal(request.request.tools, undefined)
  await interrupted.kill()

  const resumed = worker(t, { entries, compact: true })
  await resumed.checkpoint()
  const replay = await resumed.read('generate')
  assert.deepEqual(replay.request, request.request)
  resumed.reply(replay, assistant([]))
  const compacted = await resumed.checkpoint()
  assert.equal(compacted.at(-1).type, 'compaction')
  assert.deepEqual(compacted.slice(0, entries.length), entries)
  await resumed.checkpoint()
  const projected = await resumed.read('generate')
  assert.equal(projected.purpose, 'turn')
  await resumed.kill()

  const final = worker(t, { entries: compacted, compact: true })
  assert.deepEqual(await final.checkpoint(), compacted)
  assert.deepEqual((await final.read('generate')).request, projected.request)
})

test('forced compaction summarizes a saved tool boundary smaller than the normal retained tail', async (t) => {
  const before = worker(t)
  await before.checkpoint()
  before.reply(await before.read('generate'), assistant(['propose']))
  before.reply(await before.read('tool'), feedback('saved'))
  const entries = await before.checkpoint()
  await before.kill()

  const resumed = worker(t, { entries, compact: true })
  assert.deepEqual(await resumed.checkpoint(), entries)
  const summary = await resumed.read('generate')
  assert.equal(summary.purpose, 'compaction')
  resumed.reply(summary, assistant([]))
  assert.equal((await resumed.checkpoint()).at(-1).type, 'compaction')
})

test('a mixed finish is refused and a narrative reply receives only one repair across process death', async (t) => {
  const child = worker(t)
  await child.checkpoint()
  child.reply(await child.read('generate'), assistant(['finish', 'propose']))
  const operation = await child.read('tool')
  assert.equal(operation.name, 'propose')
  child.reply(operation, feedback('saved'))
  await child.checkpoint()
  child.reply(await child.read('generate'), assistant([]))
  const entries = await child.checkpoint()
  const repair = await child.read('generate')
  assert.equal(repair.purpose, 'repair')
  assert.equal(repair.request.messages.at(-2).role, 'assistant')
  assert.match(
    repair.request.messages.at(-2).content,
    /Summary of committed proposals/,
  )
  assert.match(repair.request.messages.at(-1).content, /calling propose/)
  await child.kill()

  const resumed = worker(t, { entries })
  assert.deepEqual(await resumed.checkpoint(), entries)
  const replay = await resumed.read('generate')
  assert.deepEqual(replay.request, repair.request)
  assert.equal(replay.purpose, 'repair')
  resumed.reply(replay, assistant([]))
  assert.equal((await resumed.read('done')).stopReason, 'stop')
})

test('FREE receives invalid and valid captured arguments under the published tool schema', async (t) => {
  const tool = {
    name: 'read',
    description: 'Read one segment',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['segment'],
      properties: {
        segment: { type: 'string' },
        offset: { type: 'integer', minimum: 0, default: 0 },
        cellCursor: { type: 'integer', minimum: 0, default: 0 },
      },
    },
  }
  const child = worker(t, { tools: [tool] })
  const cases = [
    { segment: 'p1_s0', offset: 0, cellCursor: null },
    { segment: 'p1_s0' },
    { segment: 'p1_s0', offset: -1 },
  ]
  for (const raw of cases) {
    await child.checkpoint()
    const turn = await child.read('generate')
    assert.deepEqual(turn.request.tools[0].function.parameters, tool.parameters)
    const response = assistant(['read'])
    response.content[0].arguments = raw
    child.reply(turn, response)
    const operation = await child.read('tool')
    assert.deepEqual(operation.args, raw)
    child.reply(
      operation,
      feedback(
        raw.cellCursor === null || raw.offset === -1
          ? 'Correct the read cursor.'
          : 'canonical passage',
      ),
    )
  }
  await child.checkpoint()
  const next = await child.read('generate')
  const history = next.request.messages.filter((msg) => msg.tool_calls)
  assert.deepEqual(
    history.map((msg) => JSON.parse(msg.tool_calls[0].function.arguments)),
    cases,
  )
  child.reply(next, assistant([]))
  assert.equal((await child.read('done')).stopReason, 'stop')
})
