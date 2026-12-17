import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { Queue } from '../src/queue.ts'
import { durableValueSchema } from 'extraction/durable-contract'
import { EXTRACT_INFERENCE_TIMEOUT_MS, start, type StartOptions } from '../src/worker.ts'
const reply = { text: '{}', inputTokens: 40, outputTokens: 20 }
function setup(t, mode = 'one', hook?) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const q = new Queue(db, hook)
  const inputs = {
    selectionId: randomUUID(),
    sourceRevisionId: '1',
    schemaRevisionId: 's',
    projectId: 'p',
    model: 'test',
    strategy: 'CATALOG',
    generation: 'g',
    catalogConcurrency: mode === 'two' || mode === 'mixed' ? 2 : 1,
  }
  const { id } = q.admit('req', inputs)
  const asks = []
  function startJob(ask = () => reply, options?: StartOptions) {
    const job = q.claim()
    const source = { runDir: 'none', pdf: 'fake' }
    const child = spawn(process.execPath, ['test/work-child.mjs', mode])
    const worker = start(
      q,
      job,
      source,
      async () => async (r, s) => {
        asks.push(r.key)
        assert.equal(db.isTransaction, false)
        return ask(r, s)
      },
      child,
      (_job, p) => durableValueSchema.array().parse(p.snapshot.values),
      options,
    )
    return { worker, job, child }
  }
  return { id, q, db, asks, startJob }
}
for (const mode of ['one', 'empty', 'two'])
  test('normal ' + mode, async (t) => {
    const { id, q, asks, startJob } = setup(t, mode)
    const { worker, child } = startJob()
    await worker.finished
    assert.equal(q.get(id).state, 'complete')
    assert.ok(child.exitCode !== null || child.signalCode !== null)
    assert.deepEqual(q.unknown(id), [])
    assert.equal(Object.keys(q.latest(id).answers).length, asks.length)
  })
for (const mode of ['crash', 'bad', 'repeat', 'wrong', 'invalid', 'truncated'])
  test('reject ' + mode, async (t) => {
    const { id, q, db, startJob } = setup(t, mode)
    const { worker } = startJob()
    await worker.finished
    assert.equal(q.get(id).state, 'failed')
    assert.equal(q.get(id).version, 0)
    assert.ok(!JSON.stringify(db.prepare('select * from job').all()).includes('secret'))
  })
test('pause last response and resume', async (t) => {
  const { id, q, startJob, asks } = setup(t)
  const { worker } = startJob(async () => {
    q.command(id, 'PAUSE')
    worker.control('PAUSE')
    return reply
  })
  await worker.finished
  assert.equal(q.get(id).state, 'paused')
  assert.equal(q.get(id).version, 1)
  assert.equal(q.unknown(id).length, 0)
  q.resume(id)
  await startJob().worker.finished
  assert.equal(q.get(id).state, 'complete')
  assert.equal(asks.length, 1)
})
for (const mode of ['two', 'mixed'])
  test('retry only the failed peer after ' + (mode === 'two' ? 'transport' : 'schema') + ' failure', async (t) => {
    const { id, q, startJob, asks } = setup(t, mode)
    const { worker } = startJob(async (r) => {
      if (r.key.startsWith('2')) return reply
      if (mode === 'two') throw Error('credential_rejected')
      return { ...reply, text: '{"x":1}' }
    })
    await worker.finished
    assert.equal(q.get(id).state, 'failed')
    assert.equal(q.get(id).version, 1)
    assert.deepEqual(Object.keys(q.latest(id).answers), ['2'.repeat(64)])
    assert.equal(q.unknown(id).length, 1)
    q.resume(id)
    await startJob().worker.finished
    assert.equal(q.get(id).state, 'complete')
    assert.deepEqual(asks.map((key) => key[0]).sort(), ['1', '1', '2'])
  })
test('stop aborts pending request', async (t) => {
  const { id, q, startJob } = setup(t)
  const { worker } = startJob(
    (r, s) =>
      new Promise((_, reject) => {
        s.addEventListener('abort', () => reject(Error('aborted')))
        q.command(id, 'STOP')
        worker.control('STOP')
      }),
  )
  await worker.finished
  assert.equal(q.get(id).state, 'stopped')
  assert.equal(q.get(id).version, 0)
})
test('disk error while saving fails drain', async (t) => {
  const { id, q, startJob } = setup(t, 'one', (op) => {
    if (op === 'commit') throw Error('no space')
  })
  const { worker } = startJob(async () => {
    q.command(id, 'PAUSE')
    worker.control('PAUSE')
    return reply
  })
  await assert.rejects(worker.finished, /save_failed/)
  assert.equal(q.get(id).version, 0)
  assert.equal(q.unknown(id).length, 1)
})
test('partial must not be final', async (t) => {
  const { id, q, startJob } = setup(t, 'partial')
  await startJob().worker.finished
  assert.equal(q.get(id).state, 'failed')
  assert.equal(q.get(id).version, 1)
})
test('stale attempt lost its lease', async (t) => {
  const { id, q, startJob } = setup(t)
  const { worker } = startJob(async () => {
    q.recover()
    q.resume(id)
    q.claim()
    return reply
  })
  await worker.finished.catch(() => {})
  assert.equal(q.get(id).version, 0)
  assert.equal(q.get(id).state, 'running')
  assert.equal(q.get(id).epoch, 2)
})

test('per-call extraction inference timeout maps to provider_unavailable, not cancelled', async (t) => {
  assert.equal(EXTRACT_INFERENCE_TIMEOUT_MS, 300_000)
  const { id, q, db, startJob } = setup(t)
  let signalAborted = false
  const { worker } = startJob(
    (_r, s) =>
      new Promise((_, reject) => {
        s.addEventListener('abort', () => {
          signalAborted = true
          reject(Error('cancelled'))
        })
      }),
    { inferenceTimeoutMs: 40 },
  )
  await worker.finished
  assert.equal(signalAborted, true)
  const finished = q.get(id)
  assert.equal(finished.state, 'failed')
  assert.equal(db.prepare('SELECT error FROM job WHERE id=?').get(id)!.error, 'provider_unavailable')
  assert.equal(q.unknown(id).length, 1)
})
