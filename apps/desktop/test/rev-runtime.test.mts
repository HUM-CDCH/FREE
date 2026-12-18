import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { durableValueSchema } from 'extraction/durable-contract'
import { Queue } from '../src/queue.ts'
import { Reviews } from '../src/reviews.ts'
import { render } from '../src/export.ts'
import { complete, rejectEcho } from '../src/transport.ts'
import { probe } from '../src/probe.ts'
import { start } from '../src/worker.ts'
import { Engine } from '../src/engine.ts'
import { Library } from '../src/library.ts'
import { Connections } from '../src/connections.ts'
import { Workspace } from '../src/workspace.ts'
import { access } from '../src/vault.ts'
import { definition, fixture } from './archive.mts'

const apiKey = randomUUID()
const target = {
  id: randomUUID(),
  provider: 'codex-cli' as const,
  model: 'pinned',
  baseUrl: 'codex://local',
  credential: 'none' as const,
  contextTokens: 128000,
  maxTokens: 8192,
}

test('deciding on doc B keeps finalized doc A finalized on review and export, while historical and post-undo stay false', async (t) => {
  const { q, lib, file, root } = fixture(t)
  const reviews = new Reviews(q)
  const connections = new Connections(q, root)
  const projectId = lib.create('TwoDocs').id
  const schemaId = lib.saveSchema(projectId, definition).id
  lib.approve(schemaId)
  const srcA = await lib.importPDF(projectId, file)
  appendFileSync(file, '#docB')
  const srcB = await lib.importPDF(projectId, file)

  const makeValue = (id: string, sel: string, title: string) => ({
    id,
    recordId: 'rec-' + id,
    fieldId: 'one',
    selectionId: sel,
    schemaRevisionId: schemaId,
    node: { id: 'one', name: 'title', type: 'string' },
    path: ['records', 0, 'title'],
    modelValue: title,
    processing: 'saved',
    grounding: 'ungrounded',
    lineage: [],
    evidence: [],
  })

  const selA = randomUUID()
  const selB = randomUUID()
  const jobA = q.admit('req-a', {
    projectId,
    sourceRevisionId: srcA.id,
    sourceName: srcA.name,
    schemaRevisionId: schemaId,
    schema: definition,
    selectionId: selA,
    strategy: 'ARTICLE',
    generation: srcA.generation,
    model: 'pinned',
    target,
    mode: 'batch',
    incompletePages: [],
  })
  q.publish(
    q.claim()!,
    1,
    {
      snapshot: {
        values: [makeValue('va', selA, 'Atlante A')],
        records: [{ title: 'Atlante A' }],
        coverage: { processingComplete: true },
      },
      answers: {},
    },
    true,
  )

  const jobB = q.admit('req-b', {
    projectId,
    sourceRevisionId: srcB.id,
    sourceName: srcB.name,
    schemaRevisionId: schemaId,
    schema: definition,
    selectionId: selB,
    strategy: 'ARTICLE',
    generation: srcB.generation,
    model: 'pinned',
    target,
    mode: 'batch',
    incompletePages: [],
  })
  q.publish(
    q.claim()!,
    1,
    {
      snapshot: {
        values: [makeValue('vb', selB, 'Atlante B')],
        records: [{ title: 'Atlante B' }],
        coverage: { processingComplete: true },
      },
      answers: {},
    },
    true,
  )

  assert.equal(reviews.decide(jobA.id, 1, 0, 'va', { action: 'APPROVED' }).revision, 1)
  assert.equal(reviews.finalize(jobA.id, 1, 1).finalized, true)
  assert.equal(reviews.decide(jobB.id, 1, 1, 'vb', { action: 'APPROVED' }).revision, 2)

  const readA = reviews.read(jobA.id)
  assert.equal(readA.revision, 2)
  assert.equal(readA.finalized, true)
  assert.equal(reviews.read(jobA.id, 1, 2).finalized, true)

  const engine = new Engine(q, lib, async () => {
    throw Error('unused')
  })
  const ws = new Workspace(q, lib, connections, engine, reviews, async () => {}, render, async () => ({ ready: true }))
  const exportedB64 = (await ws.call('export', { id: jobA.id, version: 1, revision: readA.revision, format: 'json' })) as string
  const exported = JSON.parse(Buffer.from(exportedB64, 'base64').toString('utf8'))
  assert.equal(exported.resultsVersion, 1)
  assert.equal(exported.decisionsVersion, 2)
  assert.equal(exported.reviewed, true)

  assert.equal(reviews.read(jobA.id, 1, 0).finalized, false)
  assert.equal(reviews.read(jobA.id, 1, 1).finalized, true)

  const undoneA = reviews.decide(jobA.id, 1, 2, 'va', { action: 'PENDING' })
  assert.equal(undoneA.revision, 3)
  assert.equal(undoneA.finalized, false)
  assert.equal(reviews.read(jobA.id).finalized, false)
  assert.equal(reviews.read(jobA.id, 1, 3).finalized, false)
  assert.equal(reviews.read(jobA.id, 1, 1).finalized, true)
})

let httpMode: string | number = 'stop'
const server = createServer(async (req, res) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  const payload = JSON.parse(raw)
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  if (typeof httpMode === 'number') {
    return send(httpMode, { error: { message: 'status-' + httpMode } })
  }
  const check = payload.response_format?.json_schema?.schema?.properties?.check?.enum?.[0]
  const content =
    httpMode === 'cut'
      ? '{"title":"Atla'
      : httpMode === 'cut-echo'
        ? `{"title":"${apiKey} truncated`
        : JSON.stringify(check ? { title: 'Atlante', check } : { title: 'Atlante' })
  send(200, {
    model: httpMode === 'cut-wrong-model' ? 'other-model' : 'requested',
    choices: [
      {
        message: { role: 'assistant', content },
        finish_reason: String(httpMode).startsWith('cut') ? 'length' : 'stop',
      },
    ],
    usage: { prompt_tokens: 107, completion_tokens: String(httpMode).startsWith('cut') ? 256 : 24 },
  })
})
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
after(() => {
  server.closeAllConnections()
  server.close()
})

const port = (server.address() as { port: number }).port
const httpConfig = {
  providerId: 'openai-compatible' as const,
  id: 'requested',
  baseUrl: `http://127.0.0.1:${port}/v1`,
  contextTokens: 32768,
  maxTokens: 8192,
  apiKey,
}
const sampleRequest = {
  stage: 'record',
  system: 'Record',
  user: 'Atlante',
  schema: {
    type: 'object',
    properties: { title: { type: 'string' } },
    required: ['title'],
    additionalProperties: false,
  },
  max_tokens: 256,
}

test('transport returns finish:length on extraction, keeps probe rejecting cut, accepts model aliases, and enforces echo checks on truncated replies', async () => {
  httpMode = 'stop'
  const ok = await complete(httpConfig, sampleRequest)
  assert.deepEqual(ok, { text: JSON.stringify({ title: 'Atlante' }), inputTokens: 107, outputTokens: 24 })
  assert.equal(Object.hasOwn(ok, 'finish'), false)

  httpMode = 'cut'
  const cut = await complete(httpConfig, sampleRequest)
  assert.deepEqual(cut, { text: '', inputTokens: 107, outputTokens: 256, finish: 'length' })
  await assert.rejects(probe(httpConfig), /incompatible_schema/)

  httpMode = 'cut-echo'
  await assert.rejects(complete(httpConfig, sampleRequest), /incompatible_schema/)

  // Escaped secret inside an unclosed truncated JSON string must also be rejected.
  assert.throws(() => rejectEcho('{"title":"prefix \\u0073ecret-key-val truncated', 'secret-key-val'), /incompatible_schema/)

  // Model aliases / versioned snapshot IDs in body.model are accepted (P1 parity), including on truncated extraction replies.
  httpMode = 'cut-wrong-model'
  const aliasedCut = await complete(httpConfig, sampleRequest)
  assert.deepEqual(aliasedCut, { text: '', inputTokens: 107, outputTokens: 256, finish: 'length' })
})

test('worker persists finish:length without JSON.parse and completes halved child call cleanly', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const q = new Queue(db)
  const inputs = {
    selectionId: randomUUID(),
    sourceRevisionId: 's1',
    schemaRevisionId: 'r1',
    projectId: 'p1',
    model: 'requested',
    strategy: 'ARTICLE',
    generation: 'g1',
  }
  const { id } = q.admit('req-cut', inputs)
  const job = q.claim()!

  const childCode = `
    import { createInterface } from 'node:readline';
    let inputs, answers, round = 0;
    const k1 = '1'.repeat(64), k2 = '2'.repeat(64);
    for await (const line of createInterface({ input: process.stdin })) {
      if (!round++) ({ inputs, answers } = JSON.parse(line));
      else Object.assign(answers, JSON.parse(line));
      const pending = [];
      if (!answers[k1]) {
        pending.push({ key: k1, stage: 'record', system: 's', user: 'u12', schema: { type: 'object' }, max_tokens: 256 });
      } else if (answers[k1].finish === 'length' && !answers[k2]) {
        pending.push({ key: k2, stage: 'record', system: 's', user: 'u1', schema: { type: 'object' }, max_tokens: 256 });
      }
      const done = pending.length === 0;
      console.log(JSON.stringify({
        pending, rejected: [], done,
        snapshot: {
          records: done ? [{ title: 'Atlante' }] : [],
          values: [],
          coverage: { sourceGeneration: inputs.generation, processingComplete: done },
        },
      }));
      if (done) break;
    }
  `
  const child = spawn(process.execPath, ['--input-type=module', '-e', childCode])
  let calls = 0
  const worker = start(
    q,
    job,
    { runDir: 'none', pdf: 'fake' } as never,
    async () => async (req, signal) => {
      calls++
      httpMode = calls === 1 ? 'cut' : 'stop'
      return complete(httpConfig, { ...sampleRequest, max_tokens: req.max_tokens }, signal)
    },
    child,
    (_job, p) => durableValueSchema.array().parse(p.snapshot.values),
  )
  await worker.finished
  assert.equal(calls, 2)
  assert.equal(q.get(id).state, 'complete')
  assert.deepEqual(q.unknown(id), [])
  const latest = q.latest(id)!
  assert.deepEqual(latest.answers['1'.repeat(64)], { text: '', inputTokens: 107, outputTokens: 256, finish: 'length' })
  assert.equal(latest.answers['2'.repeat(64)]?.finish, undefined)
})

test('recover() moves crashed queued jobs directly to paused so backups are not blocked by archive_busy', async (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'free-h3-'))
  const profile = join(parent, 'profile')
  const backupDir = join(parent, 'backup')
  mkdirSync(profile)
  let app1: ReturnType<typeof access> | undefined
  let app2: ReturnType<typeof access> | undefined
  t.after(() => {
    app2?.close()
    app1?.close()
    rmSync(parent, { recursive: true, force: true, maxRetries: 3 })
  })

  let jobId = ''
  app1 = access(profile, (db, root) => {
    const q = new Queue(db)
    q.recover()
    const lib = new Library(q, root, async () => {
      throw Error('unused')
    })
    const connections = new Connections(q, root)
    const engine = new Engine(q, lib, async () => {
      throw Error('unused')
    })
    const ws = new Workspace(q, lib, connections, engine, new Reviews(q), async () => {}, render, async () => ({ ready: true }))
    jobId = q.admit('req-queued', {
      projectId: 'p1',
      sourceRevisionId: 's1',
      schemaRevisionId: 'r1',
      selectionId: 'sel1',
      strategy: 'CATALOG',
      generation: 'g1',
      model: 'm1',
    }).id
    return ws.call.bind(ws)
  })
  app1.close()

  let recoveredState = ''
  let recoveredIntent = ''
  let claimedAfterRecover: unknown = 'unset'
  app2 = access(profile, (db, root) => {
    const q = new Queue(db)
    q.recover()
    const j = q.get(jobId)
    recoveredState = j.state
    recoveredIntent = j.intent
    claimedAfterRecover = q.claim()
    const lib = new Library(q, root, async () => {
      throw Error('unused')
    })
    const connections = new Connections(q, root)
    const engine = new Engine(q, lib, async () => {
      throw Error('unused')
    })
    const ws = new Workspace(q, lib, connections, engine, new Reviews(q), async () => {}, render, async () => ({ ready: true }))
    return ws.call.bind(ws)
  })

  assert.equal(recoveredState, 'paused')
  assert.equal(recoveredIntent, 'PAUSE')
  assert.equal(claimedAfterRecover, undefined)
  assert.equal(await app2.call('prepareExit', {}), false)
  await app2.call('cancelExit', {})
  await app2.call('backup', { destination: backupDir })
  assert.equal(existsSync(join(backupDir, 'archive.sqlite')), true)
})

test('definite unbilled provider rejections clear call receipt and confirmed resume clears prior unknown calls', async (t) => {
  const workChildPath = fileURLToPath(new URL('./work-child.mjs', import.meta.url))
  async function runOneCall(askFn: (req: { max_tokens: number }, signal: AbortSignal) => Promise<Awaited<ReturnType<typeof complete>>>) {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    const q = new Queue(db)
    const { id } = q.admit('req-' + randomUUID(), {
      selectionId: randomUUID(),
      sourceRevisionId: '1',
      schemaRevisionId: 's',
      projectId: 'p',
      model: 'requested',
      strategy: 'CATALOG',
      generation: 'g',
    })
    const job = q.claim()!
    const child = spawn(process.execPath, [workChildPath, 'one'])
    const worker = start(
      q,
      job,
      { runDir: 'none', pdf: 'fake' } as never,
      async () => askFn,
      child,
      (_j, p) => durableValueSchema.array().parse(p.snapshot.values),
    )
    await worker.finished
    return { q, id }
  }

  for (const status of [401, 403, 404, 429] as const) {
    httpMode = status
    const { q, id } = await runOneCall((req, signal) => complete(httpConfig, { ...sampleRequest, max_tokens: req.max_tokens }, signal))
    assert.equal(q.get(id).state, 'failed', `HTTP ${status} should fail`)
    assert.deepEqual(q.unknown(id), [], `HTTP ${status} must not leave unknown call`)
  }

  httpMode = 500
  const r500 = await runOneCall((req, signal) => complete(httpConfig, { ...sampleRequest, max_tokens: req.max_tokens }, signal))
  assert.equal(r500.q.get(r500.id).state, 'failed')
  assert.equal(r500.q.unknown(r500.id).length, 1, 'HTTP 500 must remain unknown-outcome')

  const cliConfig = { ...httpConfig, providerId: 'codex-cli' as const, apiKey: undefined, baseUrl: 'codex://local' }
  const fixturePath = fileURLToPath(new URL('./transport-fixture.mjs', import.meta.url))
  for (const mode of ['logged-out', 'wrong']) {
    const { q, id } = await runOneCall((req, signal) =>
      complete(cliConfig, { ...sampleRequest, max_tokens: req.max_tokens }, signal, [process.execPath, fixturePath, mode]),
    )
    assert.equal(q.get(id).state, 'failed', `Codex ${mode} should fail`)
    assert.deepEqual(q.unknown(id), [], `Codex ${mode} must not leave unknown call`)
  }

  // Post-turn/start Codex reroute may already have incurred usage -> MUST stay unknown-outcome.
  const rerouted = await runOneCall((req, signal) =>
    complete(cliConfig, { ...sampleRequest, max_tokens: req.max_tokens }, signal, [process.execPath, fixturePath, 'reroute']),
  )
  assert.equal(rerouted.q.get(rerouted.id).state, 'failed')
  assert.equal(rerouted.q.unknown(rerouted.id).length, 1, 'post-turn/start reroute must stay unknown')

  const { q, lib, file } = fixture(t)
  const projectId = lib.create('M3').id
  const schemaId = lib.saveSchema(projectId, definition).id
  lib.approve(schemaId)
  const src = await lib.importPDF(projectId, file)
  let attemptCount = 0
  const engine = new Engine(q, lib, async (job) => {
    attemptCount++
    if (attemptCount === 1) {
      q.calling(job, 'call-ambiguous-1')
      q.finish(job, 'provider_unavailable')
    } else if (attemptCount === 2) {
      q.finish(job, 'provider_unavailable')
    } else {
      q.publish(
        job,
        1,
        { snapshot: { records: [{ title: 'Atlante' }], values: [], coverage: { processingComplete: true } }, answers: {} },
        true,
      )
    }
    return { finished: Promise.resolve(), control() {} }
  })
  const [job] = engine.admit({
    request: randomUUID(),
    projectId,
    sourceIds: [src.id],
    schemaId,
    mode: 'single',
    target,
  })
  await engine.idle()
  assert.equal(q.unknown(job.id).length, 1)
  assert.throws(() => engine.resume(job.id, false), /unknown_call/)

  engine.resume(job.id, true)
  assert.deepEqual(q.unknown(job.id), [])
  await engine.idle()
  assert.equal(q.get(job.id).state, 'failed')
  assert.deepEqual(q.unknown(job.id), [])

  engine.resume(job.id, false)
  await engine.idle()
  assert.equal(q.get(job.id).state, 'complete')
})

test('terminal truncated leaf is dropped on incomplete done so Retry re-asks only the leaf while keeping halved parent cached', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const q = new Queue(db)
  const inputs = {
    selectionId: randomUUID(),
    sourceRevisionId: 's1',
    schemaRevisionId: 'r1',
    projectId: 'p1',
    model: 'requested',
    strategy: 'ARTICLE',
    generation: 'g1',
  }
  const { id } = q.admit('req-leaf-retry', inputs)
  const childCode = `
    import { createInterface } from 'node:readline';
    let inputs, answers, round = 0;
    const kParent = 'a'.repeat(64), kLeaf = 'b'.repeat(64);
    for await (const line of createInterface({ input: process.stdin })) {
      if (!round++) ({ inputs, answers } = JSON.parse(line));
      else Object.assign(answers, JSON.parse(line));
      const pending = [];
      let complete = false;
      if (!answers[kParent]) {
        pending.push({ key: kParent, stage: 'record', system: 's', user: 'p12', schema: { type: 'object' }, max_tokens: 256 });
      } else if (!answers[kLeaf]) {
        pending.push({ key: kLeaf, stage: 'record', system: 's', user: 'p1', schema: { type: 'object' }, max_tokens: 256 });
      } else {
        complete = answers[kLeaf].finish !== 'length';
      }
      const done = pending.length === 0;
      const truncated = done && !complete && answers[kLeaf]?.finish === 'length' ? [kLeaf] : [];
      console.log(JSON.stringify({
        pending, rejected: [], truncated, done,
        snapshot: {
          records: complete ? [{ title: 'Atlante' }] : [],
          values: [],
          coverage: { sourceGeneration: inputs.generation, processingComplete: complete },
        },
      }));
      if (done) break;
    }
  `
  const asked: string[] = []
  async function runAttempt(leafMode: 'cut' | 'stop') {
    const job = q.claim()!
    const child = spawn(process.execPath, ['--input-type=module', '-e', childCode])
    const worker = start(
      q,
      job,
      { runDir: 'none', pdf: 'fake' } as never,
      async () => async (req, signal) => {
        asked.push(req.user)
        httpMode = req.user === 'p12' ? 'cut' : leafMode
        return complete(httpConfig, { ...sampleRequest, max_tokens: req.max_tokens }, signal)
      },
      child,
      (_job, p) => durableValueSchema.array().parse(p.snapshot.values),
    )
    await worker.finished
  }

  // Attempt 1: parent truncates -> halves -> leaf also truncates -> done & incomplete (failed).
  await runAttempt('cut')
  assert.equal(q.get(id).state, 'failed')
  assert.deepEqual(asked, ['p12', 'p1'])
  const afterFail = q.latest(id)!
  assert.equal(afterFail.answers['a'.repeat(64)]?.finish, 'length', 'halved parent stays cached')
  assert.equal(afterFail.answers['b'.repeat(64)], undefined, 'indivisible truncated leaf must be dropped')

  // Attempt 2 (Retry): replays cached parent, re-asks ONLY leaf, and completes cleanly!
  q.resume(id)
  await runAttempt('stop')
  assert.equal(q.get(id).state, 'complete')
  assert.deepEqual(asked, ['p12', 'p1', 'p1'])
})

test('Pause and incompletePages never delete cached finish:length entries', async (t) => {
  const kParent = 'c'.repeat(64)
  const kLeaf = 'd'.repeat(64)
  const makeChild = () => `
    import { createInterface } from 'node:readline';
    let inputs, answers, round = 0;
    const kParent = '${kParent}', kLeaf = '${kLeaf}';
    for await (const line of createInterface({ input: process.stdin })) {
      if (!round++) ({ inputs, answers } = JSON.parse(line));
      else Object.assign(answers, JSON.parse(line));
      const pending = [];
      let complete = false;
      if (!answers[kParent]) {
        pending.push({ key: kParent, stage: 'record', system: 's', user: 'p12', schema: { type: 'object' }, max_tokens: 256 });
      } else if (!answers[kLeaf]) {
        pending.push({ key: kLeaf, stage: 'record', system: 's', user: 'p1', schema: { type: 'object' }, max_tokens: 256 });
      } else {
        complete = answers[kLeaf].finish !== 'length';
      }
      const done = pending.length === 0;
      const truncated = done && !complete && answers[kLeaf]?.finish === 'length' ? [kLeaf] : [];
      console.log(JSON.stringify({
        pending, rejected: [], truncated, done,
        snapshot: {
          records: complete ? [{ title: 'Atlante' }] : [],
          values: [],
          coverage: { sourceGeneration: inputs.generation, processingComplete: complete },
        },
      }));
      if (done) break;
    }
  `

  // Case 1: Pause arrives while final leaf call is in flight -> neither parent nor leaf is deleted.
  for (const leafMode of ['stop', 'cut'] as const) {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    const q = new Queue(db)
    const { id } = q.admit('req-pause-' + leafMode, {
      selectionId: randomUUID(),
      sourceRevisionId: 's1',
      schemaRevisionId: 'r1',
      projectId: 'p1',
      model: 'requested',
      strategy: 'ARTICLE',
      generation: 'g1',
      incompletePages: [],
    })
    const job = q.claim()!
    const child = spawn(process.execPath, ['--input-type=module', '-e', makeChild()])
    const worker = start(
      q,
      job,
      { runDir: 'none', pdf: 'fake' } as never,
      async () => async (req, signal) => {
        if (req.user === 'p12') {
          httpMode = 'cut'
          return complete(httpConfig, { ...sampleRequest, max_tokens: req.max_tokens }, signal)
        }
        q.command(id, 'PAUSE')
        worker.control('PAUSE')
        httpMode = leafMode
        return complete(httpConfig, { ...sampleRequest, max_tokens: req.max_tokens }, signal)
      },
      child,
      (_job, p) => durableValueSchema.array().parse(p.snapshot.values),
    )
    await worker.finished
    assert.equal(q.get(id).state, 'paused', `pause(${leafMode}) should end paused`)
    const saved = q.latest(id)!
    assert.equal(saved.answers[kParent]?.finish, 'length', `pause(${leafMode}) must preserve cached parent`)
    if (leafMode === 'cut') {
      assert.equal(saved.answers[kLeaf]?.finish, 'length', 'pause(cut) must not prune truncated leaf on pause')
    }
  }

  // Case 2: Source has incompletePages (missing === true) -> cached finish:length entries survive.
  for (const leafMode of ['stop', 'cut'] as const) {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    const q = new Queue(db)
    const { id } = q.admit('req-missing-' + leafMode, {
      selectionId: randomUUID(),
      sourceRevisionId: 's1',
      schemaRevisionId: 'r1',
      projectId: 'p1',
      model: 'requested',
      strategy: 'ARTICLE',
      generation: 'g1',
      incompletePages: [2],
    })
    const job = q.claim()!
    const child = spawn(process.execPath, ['--input-type=module', '-e', makeChild()])
    const worker = start(
      q,
      job,
      { runDir: 'none', pdf: 'fake' } as never,
      async () => async (req, signal) => {
        httpMode = req.user === 'p12' ? 'cut' : leafMode
        return complete(httpConfig, { ...sampleRequest, max_tokens: req.max_tokens }, signal)
      },
      child,
      (_job, p) => durableValueSchema.array().parse(p.snapshot.values),
    )
    await worker.finished
    assert.equal(q.get(id).state, 'failed', `missing(${leafMode}) should fail with source_incomplete`)
    assert.equal((db.prepare('SELECT error FROM job WHERE id=?').get(id) as { error: string | null }).error, 'source_incomplete')
    const saved = q.latest(id)!
    assert.equal(saved.answers[kParent]?.finish, 'length', `missing(${leafMode}) must preserve cached parent`)
    if (leafMode === 'cut') {
      assert.equal(saved.answers[kLeaf]?.finish, 'length', 'missing(cut) must preserve truncated leaf on source_incomplete')
    }
  }
})
