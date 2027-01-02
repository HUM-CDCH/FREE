import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { Queue } from '../src/queue.ts'
import { complete } from '../src/transport.ts'
import { durableValueSchema } from 'extraction/durable-contract'
import { EXTRACT_INFERENCE_TIMEOUT_MS, screenGuidance, start, type StartOptions } from '../src/worker.ts'
import type { LiveProgress } from '../src/durable.ts'
const reply = { text: '{}', inputTokens: 40, outputTokens: 20 }
function setup(t, mode = 'one', hook?, overrides = {}) {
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
    ...overrides,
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
test('PDF calls reject mismatched images, injected metadata, wrong roles and budget drift before dispatch', async t => {
  const target = { provider: 'vllm', contextTokens: 32768, maxTokens: 1024 }
  const inputs = { target, reasoningTarget: target, replayKeyVersion: 4, options: { strategy: 'catalog', reader: 'vision-v1' } }
  for (const [mode, error] of [
    ['one', 'reader_failed'],
    ['vision-digest', 'stale_source'],
    ['vision-metadata', 'reader_failed'],
    ['vision-text', 'reader_failed'],
    ['vision-budget', 'invalid_budget'],
    ['vision-index', 'invalid_budget'],
    ['vision-window', 'invalid_budget'],
    ['vision-role', 'reader_failed'],
    ['vision-verifier-role', 'reader_failed'],
    ['vision-overrun', 'invalid_budget'],
  ]) {
    const { id, q, asks, startJob } = setup(t, mode, undefined, inputs)
    await startJob(() => ({ ...reply, inputTokens: 2001 })).worker.finished
    assert.equal(q.get(id).error, error, mode)
    assert.equal(asks.length, mode === 'vision-overrun' ? 1 : 0, mode)
    assert.equal(q.get(id).version, 0)
    assert.deepEqual(q.unknown(id), [])
  }
  const { id, q, asks, startJob } = setup(t, 'vision-legacy', undefined, { ...inputs, replayKeyVersion: 3,
    options: { strategy: 'catalog', unified: { defaults: 12, entry_version: 13 } } })
  await startJob().worker.finished
  assert.equal(q.get(id).error, 'reader_failed')
  assert.equal(asks.length, 0)
})

test('PDF calls reject injected guidance, incomplete audits and examples on independent verification', async t => {
  const target = { provider: 'vllm', contextTokens: 32768, maxTokens: 1024 }
  const inputs = { target, replayKeyVersion: 4, options: { strategy: 'catalog', reader: 'vision-v1' } }
  const node = { id: 'title', name: 'title', type: 'string' }
  const guidance = [{ id: 'safe', candidate: { node, fieldId: node.id, value: 'sample', meaning: 'c'.repeat(64) } }]
  for (const mismatch of ['unknown', 'value', 'missing', 'omission', 'duplicate', 'verify', 'digest']) {
    const { id, q, asks, startJob } = setup(t, 'vision-audit-' + mismatch, undefined, inputs)
    await startJob(() => reply, { guidance }).worker.finished
    assert.equal(q.get(id).error, 'reader_failed', mismatch)
    assert.equal(asks.length, 0)
    assert.equal(q.get(id).version, 0)
    assert.deepEqual(q.unknown(id), [])
  }
})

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
test('Article schedules at most two HTTP calls and keeps legacy or CLI attempts serial', async (t) => {
  for (const [provider, reasoning, replayKeyVersion, limit] of [
    ['ollama', undefined, 3, 2],
    ['openai-compatible', 'vllm', 3, 2],
    ['openai-compatible', undefined, 2, 1],
    ['codex-cli', 'openai', 3, 1],
    ['openai', 'claude-code', 3, 1],
  ] as const) {
    const { id, q, asks, startJob } = setup(t, 'p2-many', undefined, {
      strategy: 'ARTICLE', target: { provider }, reasoningTarget: reasoning ? { provider: reasoning } : undefined,
      replayKeyVersion, catalogConcurrency: 4,
    })
    let active = 0, peak = 0
    const { worker } = startJob(async () => {
      peak = Math.max(peak, ++active)
      await new Promise<void>(resolve => setImmediate(resolve))
      active--
      return reply
    })
    await worker.finished
    assert.equal(q.get(id).state, 'complete')
    assert.equal(asks.length, 3)
    assert.equal(peak, limit, provider)
  }
})

test('Article stop aborts both admitted calls without scheduling the next window', async (t) => {
  const { id, q, asks, startJob } = setup(t, 'p2-many', undefined, {
    strategy: 'ARTICLE', target: { provider: 'openai' }, replayKeyVersion: 3,
  })
  const aborted: string[] = []
  const { worker } = startJob(async (request, signal) => {
    await new Promise<void>(resolve => setImmediate(resolve))
    if (asks.length === 2 && !signal.aborted) {
      q.command(id, 'STOP')
      worker.control('STOP')
    }
    if (signal.aborted) aborted.push(request.key)
    return reply
  })
  await worker.finished
  assert.equal(q.get(id).state, 'stopped')
  assert.equal(q.get(id).version, 0)
  assert.equal(asks.length, 2)
  assert.deepEqual(aborted.sort(), asks.sort())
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

test('a progressing response can outlive the inference inactivity limit, including without field previews', async t => {
  const { id, q, startJob } = setup(t)
  const { worker } = startJob(async (request, signal) => {
    assert.equal(request.timeoutMs, 300)
    for (let n = 0; n < 8; n++) {
      await new Promise(resolve => setTimeout(resolve, 55))
      assert.equal(signal.aborted, false)
      request.onProviderData()
    }
    return reply
  }, { inferenceTimeoutMs: 300 })
  await worker.finished
  assert.equal(q.get(id).state, 'complete')
  assert.deepEqual(q.unknown(id), [])
})

test('an explicit format refusal renews the worker inactivity timer before the HTTP fallback', async t => {
  const { id, q, startJob } = setup(t)
  const config = {
    providerId: 'openai-compatible' as const, id: 'test', baseUrl: 'http://127.0.0.1:8000/v1',
    contextTokens: 32768, maxTokens: 8192, apiKey: randomUUID(),
  }
  const structured: boolean[] = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const formatted = !!JSON.parse(init.body).response_format
    structured.push(formatted)
    // Each response fits the idle budget, but the two waits together exceed it.
    await new Promise(resolve => setTimeout(resolve, formatted ? 700 : 450))
    init.signal.throwIfAborted()
    if (formatted) return Response.json({ error: { message: 'Unsupported response_format' } }, { status: 400 })
    return Response.json({
      choices: [{ message: { content: '{}' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 40, completion_tokens: 20 },
    })
  })
  const { worker } = startJob((request, signal) => complete(config, {
    ...request, schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
  }, signal), { inferenceTimeoutMs: 1000 })
  await worker.finished
  assert.deepEqual(structured, [true, false])
  assert.equal(q.get(id).state, 'complete')
  assert.deepEqual(q.unknown(id), [])
})

test('inactivity leaves an unknown outcome and a dedicated timeout error', async (t) => {
  assert.equal(EXTRACT_INFERENCE_TIMEOUT_MS, 1_800_000)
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
  assert.equal(db.prepare('SELECT error FROM job WHERE id=?').get(id)!.error, 'inference_timeout')
  assert.equal(q.unknown(id).length, 1)
})

test('P2 worker forwards adoptedSnapshot, reprocessValueIds, priorAnswers, guidance and streams LiveProgress', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const q = new Queue(db)
  const sel1 = randomUUID()
  const baseInputs = {
    selectionId: sel1,
    sourceRevisionId: 'src-1',
    schemaRevisionId: 'sch-1',
    projectId: 'proj-1',
    model: 'test',
    strategy: 'CATALOG',
    generation: 'gen-1',
    catalogConcurrency: 1,
    replayKeyVersion: 2,
  }
  const { id } = q.admit('req-p2', baseInputs)
  const claimed1 = q.claim()!
  q.publish(
    claimed1,
    1,
    {
      snapshot: {
        records: [{ title: 'Old' }],
        values: [
          {
            id: 'v-old',
            recordId: 'r-0',
            fieldId: 'f-title',
            path: ['records', 0, 'title'],
            selectionId: sel1,
            schemaRevisionId: 'sch-1',
            node: { id: 'f-title', name: 'title', type: 'string' },
            modelValue: 'Old',
            evidence: [],
            grounding: 'ungrounded',
            processing: 'saved',
            lineage: [],
          },
        ],
        coverage: { sourceGeneration: 'gen-1', processingComplete: false },
      },
      answers: { ['a'.repeat(64)]: { text: '{"ok":true}', inputTokens: 10, outputTokens: 5 } },
    },
    false,
  )
  q.command(id, 'PAUSE')
  q.finish(claimed1)
  const head = q.get(id)
  const sel2 = randomUUID()
  const staged = q.stageSelection(id, head.controlVersion, { ...baseInputs, selectionId: sel2, schemaRevisionId: 'sch-2' })
  const adopted = q.adoptSelection(id, staged.controlVersion, staged.selectionId, ['v-old'])
  q.durableCommand(id, { id: randomUUID(), expectedVersion: adopted.controlVersion, action: 'resume' })

  const claimed2 = q.claim()!
  const progressEvents: LiveProgress[] = []
  const child = spawn(process.execPath, ['test/work-child.mjs', 'p2'])
  const worker = start(
    q,
    claimed2,
    { runDir: 'none', pdf: 'fake' } as any,
    async () => async () => reply,
    child,
    (_job, p) => durableValueSchema.array().parse(p.snapshot.values),
    {
      guidance: [{ id: 'g-1', candidate: { fieldId: 'f-title', node: { id: 'f-title', name: 'title', type: 'string' }, value: 'Fixed' } }],
      onProgress: (p) => progressEvents.push(p),
    },
  )
  await worker.finished
  assert.equal(q.get(id).state, 'complete')
  const latest = q.latest(id)!
  assert.deepEqual(latest.snapshot.coverage.p2Received, {
    adoptedVersion: 1,
    reprocessValueIds: ['v-old'],
    priorAnswerKeys: ['a'.repeat(64)],
    guidanceIds: ['g-1'],
    guidanceHistory: [['g-1']],
  })
  assert.ok(progressEvents.length >= 2)
  assert.deepEqual(progressEvents[0].discovery, { found: [{ segment: 'p1_s0', label: 'Record 1' }] })
  assert.deepEqual(progressEvents[0].reading, [0])
  assert.equal(progressEvents[0].recordsFinal, false)
  assert.equal(progressEvents[0].plannedUnits?.[0].ordinal, 0)
  assert.equal(progressEvents.at(-1)!.discovery, null)
  assert.deepEqual(progressEvents.at(-1)!.reading, [])
  assert.equal(progressEvents.at(-1)!.recordsFinal, true)
})

test('screenGuidance drops any candidate containing a secret and retains safe candidates', async () => {
  const safe = { id: 'g-safe', candidate: { fieldId: 'f1', value: 'Alpine Flora', sourceContext: '{"text":"clean"}' } }
  const leakyValue = { id: 'g-leaky-val', candidate: { fieldId: 'f1', value: 'sk-live-secret-123', sourceContext: '{}' } }
  const leakyContext = { id: 'g-leaky-ctx', candidate: { fieldId: 'f1', value: 'clean', sourceContext: '{"text":"https://auth.openai.com/oauth/authorize?code=1"}' } }
  const leakyKey = { id: 'g-leaky-key', candidate: { fieldId: 'f1', value: [{ 'sk-live-secret-123': 'clean' }] } }
  const screened = await screenGuidance([safe, leakyValue, leakyContext, leakyKey], async (texts) =>
    texts.some((t) => t.includes('sk-live-secret-123') || t.includes('auth.openai.com')),
  )
  assert.deepEqual(screened.map((g) => g.id), ['g-safe'])
})

test('Resume during PAUSING does NOT auto-requeue when draining provider call times out leaving an unknown call (#2)', async (t) => {
  const { id, q, startJob } = setup(t)
  const { worker } = startJob(
    async (_r, s) => {
      // Request pause while call is in flight, then request resume (setting pendingResume=1), then time out!
      const head0 = q.get(id)
      const paused = q.durableCommand(id, { id: randomUUID(), expectedVersion: head0.controlVersion, action: 'pause' })
      q.durableCommand(id, { id: randomUUID(), expectedVersion: paused.response.controlVersion, action: 'resume' })
      assert.equal(q.get(id).pendingResume, true)
      return new Promise((_, reject) => {
        s.addEventListener('abort', () => reject(Error('cancelled')))
      })
    },
    { inferenceTimeoutMs: 40 },
  )
  await worker.finished
  const after = q.get(id)
  assert.equal(q.unknown(id).length, 1, 'timed-out draining call must remain unanswered/unknown')
  assert.equal(after.state, 'paused', 'finish() must stay paused when unknown > 0 instead of auto-requeuing')
  assert.equal(after.pendingResume, false)
})

test('Selection A -> B -> C passes cumulative priorAnswers, refreshes guidance every round, and reports only active reading entries (#6, #7, #18)', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const q = new Queue(db)
  const selA = randomUUID()
  const baseInputs = {
    selectionId: selA,
    sourceRevisionId: 'src-1',
    schemaRevisionId: 'sch-1',
    projectId: 'proj-1',
    model: 'test',
    strategy: 'CATALOG',
    generation: 'gen-1',
    catalogConcurrency: 1,
    replayKeyVersion: 2,
  }
  const { id } = q.admit('req-abc', baseInputs)
  // Selection A publishes window 1 answer ('a'*64)
  const claimA = q.claim()!
  q.publish(
    claimA,
    1,
    {
      snapshot: { records: [], values: [], coverage: { sourceGeneration: 'gen-1', processingComplete: false } },
      answers: { ['a'.repeat(64)]: { text: '{"w":1}', inputTokens: 10, outputTokens: 5 } },
    },
    false,
  )
  q.command(id, 'PAUSE')
  q.finish(claimA)
  // Selection B adopts v1 and publishes window 2 answer ('b'*64) WITHOUT 'a'*64 in its own checkpoint answers
  const selB = randomUUID()
  const stagedB = q.stageSelection(id, q.get(id).controlVersion, { ...baseInputs, selectionId: selB })
  const adoptedB = q.adoptSelection(id, stagedB.controlVersion, stagedB.selectionId, [])
  q.durableCommand(id, { id: randomUUID(), expectedVersion: adoptedB.controlVersion, action: 'resume' })
  const claimB = q.claim()!
  q.publish(
    claimB,
    1,
    {
      snapshot: { records: [], values: [], coverage: { sourceGeneration: 'gen-1', processingComplete: false } },
      answers: { ['b'.repeat(64)]: { text: '{"w":2}', inputTokens: 10, outputTokens: 5 } },
    },
    false,
  )
  q.command(id, 'PAUSE')
  q.finish(claimB)
  // Selection C adopts v2 and runs with 3 pending entries at concurrency=1, refreshing guidance mid-attempt!
  const selC = randomUUID()
  const stagedC = q.stageSelection(id, q.get(id).controlVersion, { ...baseInputs, selectionId: selC, catalogConcurrency: 1 })
  const adoptedC = q.adoptSelection(id, stagedC.controlVersion, stagedC.selectionId, [])
  q.durableCommand(id, { id: randomUUID(), expectedVersion: adoptedC.controlVersion, action: 'resume' })

  const claimC = q.claim()!
  let guidanceRound = 0
  const progressEvents: LiveProgress[] = []
  const child = spawn(process.execPath, ['test/work-child.mjs', 'p2-many'])
  const worker = start(
    q,
    claimC,
    { runDir: 'none', pdf: 'fake' } as any,
    async () => async () => reply,
    child,
    (_job, p) => durableValueSchema.array().parse(p.snapshot.values),
    {
      loadGuidance: async () => {
        guidanceRound++
        return guidanceRound === 1
          ? [{ id: 'g-initial', candidate: { fieldId: 'f', value: 'v1' } }]
          : [{ id: 'g-refreshed', candidate: { fieldId: 'f', value: 'v2' } }]
      },
      onProgress: (p) => progressEvents.push(p),
    },
  )
  await worker.finished
  assert.equal(q.get(id).state, 'complete')
  const p2 = q.latest(id)!.snapshot.coverage.p2Received as any
  // #6: Selection C received BOTH Selection A's ('a'*64) AND Selection B's ('b'*64) prior answers!
  assert.deepEqual(p2.priorAnswerKeys, ['a'.repeat(64), 'b'.repeat(64)])
  // #7: Mid-attempt round replies refreshed guidance from ['g-initial'] to ['g-refreshed']!
  assert.deepEqual(p2.guidanceHistory[0], ['g-initial'])
  assert.deepEqual(p2.guidanceHistory[1], ['g-refreshed'])
  // #18: With concurrency=1 and 3 pending entries, reading NEVER exceeds 1 active entry at a time!
  const nonEmptyReadings = progressEvents.map((p) => p.reading ?? []).filter((r) => r.length > 0)
  assert.ok(nonEmptyReadings.length >= 3)
  assert.ok(nonEmptyReadings.every((r) => r.length === 1), `expected at most 1 reading entry at concurrency=1, got ${JSON.stringify(nonEmptyReadings)}`)
})

test('Round 2 #5: allPriorAnswers excludes truncated (finish: length) replies across selections so Retry never loops', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const q = new Queue(db)
  const selA = randomUUID()
  const baseInputs = {
    selectionId: selA,
    sourceRevisionId: 'src-trunc',
    schemaRevisionId: 'sch-1',
    projectId: 'proj-1',
    model: 'test',
    strategy: 'CATALOG',
    generation: 'gen-1',
    catalogConcurrency: 1,
    replayKeyVersion: 2,
  }
  const { id } = q.admit('req-trunc-prior', baseInputs)
  const claimA = q.claim()!
  const kValid = 'a'.repeat(64)
  const kTrunc = 'b'.repeat(64)
  q.publish(
    claimA,
    1,
    {
      snapshot: { records: [], values: [], coverage: { sourceGeneration: 'gen-1', processingComplete: false } },
      answers: {
        [kValid]: { text: '{"ok":true}', inputTokens: 10, outputTokens: 5 },
        [kTrunc]: { text: '', inputTokens: 10, outputTokens: 256, finish: 'length' },
      },
    },
    false,
  )
  q.command(id, 'PAUSE')
  q.finish(claimA)
  const prior = q.allPriorAnswers(id, 1)
  assert.deepEqual(Object.keys(prior), [kValid], 'truncated finish:length reply must NOT enter allPriorAnswers')
})

test('Round 2 #10 & #11: guidance refresh errors never drop already-paid replies (PAUSE, mid-run RUN, final RUN) and promptDigest/request persist compactly', async (t) => {
  // Case A: Draining PAUSE — loadGuidance must be skipped and paid reply MUST commit with 0 unknown calls!
  {
    const { id, q, startJob } = setup(t, 'p2-many')
    let guidanceCalls = 0
    const { worker } = startJob(
      async () => {
        q.command(id, 'PAUSE')
        return reply
      },
      {
        loadGuidance: async () => {
          guidanceCalls++
          if (guidanceCalls > 1) throw Error('keyring_unavailable')
          return [{ id: 'g-1', candidate: { fieldId: 'f', value: 'v' } }]
        },
      },
    )
    await worker.finished
    assert.equal(guidanceCalls, 1, 'loadGuidance must NOT run while draining a PAUSE')
    assert.equal(q.get(id).state, 'paused')
    assert.deepEqual(q.unknown(id), [], 'paid reply must be marked answered')
    assert.equal(Object.keys(q.latest(id)!.answers).length, 1, 'paid reply must be checkpointed')
  }

  // Case B: Mid-run RUN with more calls pending — loadGuidance throws keyring_unavailable AFTER round 1 paid reply.
  // Round 1 paid reply MUST commit first, and THEN fail cleanly with keyring_unavailable before round 2!
  {
    const { id, q, startJob } = setup(t, 'p2-many')
    let guidanceCalls = 0
    let providerCalls = 0
    const { worker } = startJob(
      async () => {
        providerCalls++
        return reply
      },
      {
        loadGuidance: async () => {
          guidanceCalls++
          if (guidanceCalls > 1) throw Error('keyring_unavailable')
          return [{ id: 'g-1', candidate: { fieldId: 'f', value: 'v' } }]
        },
      },
    )
    await worker.finished
    assert.equal(providerCalls, 1, 'must NOT dispatch round 2 after keyring_unavailable')
    assert.equal(q.get(id).state, 'failed')
    assert.equal(q.get(id).error, 'keyring_unavailable')
    assert.deepEqual(q.unknown(id), [], 'round 1 paid reply must be marked answered')
    assert.equal(Object.keys(q.latest(id)!.answers).length, 1, 'round 1 paid reply must be checkpointed')
  }

  // Case C: Final RUN call — loadGuidance throws keyring_unavailable, but no further calls exist -> job COMPLETES!
  {
    const { id, q, startJob } = setup(t, 'one')
    let guidanceCalls = 0
    const { worker } = startJob(
      async () => reply,
      {
        loadGuidance: async () => {
          guidanceCalls++
          if (guidanceCalls > 1) throw Error('keyring_unavailable')
          return [{ id: 'g-1', candidate: { fieldId: 'f', value: 'v' } }]
        },
      },
    )
    await worker.finished
    assert.equal(q.get(id).state, 'complete')
    assert.deepEqual(q.unknown(id), [])
    assert.equal(Object.keys(q.latest(id)!.answers).length, 1)
  }

  // Case D (#11): worker persists promptDigest, stage, and compact request (without bulky sourceContext) into answers!
  {
    const { id, q, startJob } = setup(t, 'p2-audit')
    const { worker } = startJob(async () => reply, {
      loadGuidance: async () => [{ id: 'g-audit', candidate: { fieldId: 'f1', value: 'Beta' } }],
    })
    await worker.finished
    assert.equal(q.get(id).state, 'complete')
    const savedAns = q.latest(id)!.answers['1'.repeat(64)]!
    assert.equal(savedAns.promptDigest, 'f'.repeat(64))
    assert.equal(savedAns.stage, 'entry')
    assert.deepEqual(savedAns.request?.examples, [
      { id: 'g-audit', fieldId: 'f1', meaning: 'm1', value: 'Beta', grounded: true },
    ])
    assert.equal(JSON.stringify(savedAns).includes('HUGE-SOURCE-CONTEXT'), false)
    assert.deepEqual(savedAns.request?.omissions, [{ id: 'om-1', reason: 'budget' }])
    assert.deepEqual(savedAns.request?.budget, { counted: 120, context: 32768, reserve: 256 })
  }
})
