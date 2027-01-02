import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { REFERENCE_ARTICLE } from 'extraction/extraction-method'
import { appendFileSync } from 'node:fs'
import { definition, fixture, makeParse } from './archive.mts'
import { Library } from '../src/library.ts'

import { setTimeout as delay } from 'node:timers/promises'
import { buildValidatedOptions, checkCalculationReader, Engine, supportedOptions } from '../src/engine.ts'
import { sameModelConfig, type ModelConfig } from '../src/connections.ts'
const target = {
  id: randomUUID(),
  provider: 'codex-cli',
  model: 'pinned',
  baseUrl: 'codex://local',
  credential: 'none',
  contextTokens: 128000,
  maxTokens: 8192,
}
const updated = { ...target, id: randomUUID(), model: 'subsequent' }
const answer = {
  snapshot: { records: [{ title: 'Atlante' }], values: [], coverage: { processingComplete: true } },
  answers: {},
}
async function setup(t, runImpl?) {
  const { q, lib, db, file } = fixture(t)
  const projectId = lib.create('A').id
  const other = lib.create('B').id
  const schemaId = lib.saveSchema(projectId, definition).id
  const a = await lib.importPDF(projectId, file)
  appendFileSync(file, '#2')
  const b = await lib.importPDF(projectId, file)
  const c = await lib.importPDF(other, file)
  const req = {
    projectId,
    schemaId,
    sourceIds: [a.id, b.id],
    target: { ...target },
    request: randomUUID(),
    mode: 'batch',
  }
  const starts = [],
    controls = []
  const run = async (job, source) => {
    assert.equal(db.isTransaction, false)
    assert.equal(source.id, job.inputs.sourceRevisionId)
    starts.push(job)
    if (runImpl) return await runImpl(job, q)
    const { promise, resolve, reject } = Promise.withResolvers()
    const finish = () => {
      try {
        q.finish(job)
        resolve()
      } catch (e) {
        reject(e)
      }
    }
    const timer = setTimeout(() => {
      try {
        q.publish(job, 1, answer, true)
        resolve()
      } catch (e) {
        reject(e)
      }
    }, 80)
    return {
      finished: promise,
      control(intent) {
        controls.push([job.id, intent])
        clearTimeout(timer)
        setTimeout(finish, 25)
      },
    }
  }
  const engine = new Engine(q, lib, run)
  return { q, lib, db, req, a, b, c, engine, controls, starts, run }
}
const wait = async (ready) => {
  for (let i = 0; i < 200; i++) {
    if (ready()) return
    await delay(5)
  }
  assert.fail('Timeout')
}
test('a single restart commits Stop only with its replacement and protects pending inputs', async t => {
  const { q, req, a, b, engine, db, starts } = await setup(t)
  const original = { ...req, mode: 'single' as const, sourceIds: [a.id] }
  const [first] = engine.admit(original)
  engine.control(first.id, 'PAUSE')
  const paused = q.get(first.id)
  const restart = { extractionId: first.id, expectedVersion: paused.controlVersion }
  const replacement = { ...original, request: randomUUID(), restart }
  assert.throws(() => engine.admit({ ...replacement, mode: 'sample' }), /invalid_request/)
  assert.throws(() => engine.admit({ ...replacement, sourceIds: [b.id] }), /control_conflict/)
  assert.throws(() => engine.admit({ ...replacement, restart: { ...restart, expectedVersion: paused.controlVersion + 1 } }), /control_conflict/)
  assert.deepEqual(q.get(first.id), paused)
  db.exec("CREATE TEMP TRIGGER fail_restart BEFORE INSERT ON job BEGIN SELECT RAISE(ABORT, 'queue refused'); END")
  assert.throws(() => engine.admit(replacement), /queue refused/)
  db.exec('DROP TRIGGER fail_restart')
  assert.deepEqual(q.get(first.id), paused)
  assert.equal(db.prepare('SELECT count(*) AS n FROM command').get()!.n, 0)
  const [other] = engine.admit({ ...original, request: randomUUID(), mode: 'sample' })
  assert.throws(() => engine.admit(replacement), /document_busy/)
  assert.deepEqual(q.get(first.id), paused)
  engine.control(other.id, 'STOP')
  const command = action => q.durableCommand(first.id, { id: randomUUID(), expectedVersion: q.get(first.id).controlVersion, action })
  command('editing')
  const pending = q.get(first.id)
  assert.ok(pending.pendingSelection)
  restart.expectedVersion = pending.controlVersion
  assert.throws(() => engine.admit(replacement), /selection_pending/)
  assert.deepEqual(q.get(first.id), pending)
  command('discard')
  restart.expectedVersion = q.get(first.id).controlVersion
  const [next] = engine.admit(replacement)
  assert.equal(q.get(first.id).state, 'stopped')
  assert.equal(q.get(first.id).controlVersion, restart.expectedVersion + 1)
  assert.equal(engine.admit(replacement)[0].id, next.id)
  assert.throws(() => engine.admit({ ...original, request: replacement.request }), /request_conflict/)
  assert.throws(() => engine.admit({ ...replacement, request: randomUUID() }), /control_conflict/)
  await engine.idle()
  assert.deepEqual(starts.map(job => job.id), [next.id])
})

test('new PDF admissions reject NuExtract while unknown historical calls await valid Reasoning', async t => {
  const { q, req, a, b, engine } = await setup(t)
  const fields = { ...target, id: randomUUID(), provider: 'vllm', baseUrl: 'https://example.invalid/v1', model: 'NuExtract3' }
  const reasoningTarget = { ...fields, model: 'instruction' }
  const request = { ...req, mode: 'single', sourceIds: [a.id], target: fields, reasoningTarget }
  assert.throws(() => engine.admit(request), /vision_unsupported/)
  assert.throws(() => engine.admit({ ...request, mode: 'sample', request: randomUUID(), sourceIds: [b.id] }), /vision_unsupported/)
  const [fresh] = engine.admit({ ...request, target: reasoningTarget })
  await engine.idle()
  const legacy = { ...fresh.inputs, selectionId: randomUUID(), target: fields, model: fields.model,
    replayKeyVersion: 3, options: { strategy: 'article', article: REFERENCE_ARTICLE } }
  delete legacy.reasoningTarget
  const { id } = q.admit(randomUUID(), legacy)
  const attempt = q.claim()!
  q.calling(attempt, 'unresolved')
  q.finish(attempt, 'provider_unavailable')
  const head = q.get(id)
  const cmd = { id: randomUUID(), action: 'retry' as const, expectedVersion: head.controlVersion }
  assert.throws(() => engine.durableCommand(id, cmd, { confirmedUnknown: true }), /reasoning_model_required/)
  assert.deepEqual(q.unknown(id), ['unresolved'])
  assert.deepEqual(q.get(id), head)
  engine.resume(id, true, undefined, undefined, reasoningTarget)
  assert.equal(q.get(id).inputs.nuExtractVersion, undefined, 'adding Reasoning must keep legacy Fields')
  await engine.idle()
})

test('PDF admission requires instruction models in both roles without guessing from a generic endpoint ID', async t => {
  const { req, a, engine, starts } = await setup(t)
  const single = { ...req, mode: 'single', sourceIds: [a.id] }
  const template = { ...updated, provider: 'vllm', baseUrl: 'http://localhost/v1', model: 'NuExtract3' }
  assert.throws(() => engine.admit({ ...single, target: template, reasoningTarget: target }), /vision_unsupported/)
  assert.throws(() => engine.admit({ ...single, reasoningTarget: template }), /vision_unsupported/)
  assert.throws(() => engine.admitBatch({
    batchId: randomUUID(), projectId: req.projectId, schemaRevisionId: req.schemaId, strategy: 'ARTICLE',
    trial: true, selectionDigest: 'a'.repeat(64), createdAt: new Date().toISOString(),
    target: template, reasoningTarget: target, startPage: null, catalogConcurrency: 1,
    options: { strategy: 'article', reader: 'vision-v1' }, schema: definition, members: [{
      sourceDocumentId: a.documentId, sourceRevisionId: a.id, sourceName: a.name, sourceSha256: a.sha256,
      sourceDigest: a.digest, generation: a.generation, incompletePages: [],
    }],
  }), /vision_unsupported/)
  assert.equal(starts.length, 0)
  const [job] = engine.admit({ ...single, target: { ...template, provider: 'openai-compatible' } })
  assert.equal(job.inputs.replayKeyVersion, 4)
  await engine.idle()
})

test('unapproved single and pilot (up to 5 docs) allowed; batch gated on approval; executable schema enforced', async (t) => {
  const { q, lib, req, a, b, engine } = await setup(t)
  // Full batch is gated on approval.
  assert.throws(() => engine.admit(req), /schema_unapproved/)

  // Single-doc extraction is allowed before approval (only 1 doc, no batchId).
  assert.throws(() => engine.admit({ ...req, mode: 'single', sourceIds: [a.id, b.id] }), /invalid_request/)
  const [singleJob] = engine.admit({ ...req, request: randomUUID(), mode: 'single', sourceIds: [a.id] })
  assert.equal(singleJob.inputs.mode, 'single')
  assert.equal(singleJob.inputs.batchId, undefined)
  await engine.idle()
  assert.equal(q.get(singleJob.id).state, 'complete')

  // Pilot (mode: 'sample') allows up to 5 documents before approval, with shared batchId when >1.
  const extraIds = [a.id, b.id]
  const { dirname, join } = await import('node:path')
  const { writeFileSync } = await import('node:fs')
  const scratchDir = dirname(dirname(dirname(a.pdf)))
  for (let i = 0; i < 4; i++) {
    const extraPath = join(scratchDir, `extra-${i}.pdf`)
    writeFileSync(extraPath, `%PDF-1.6\nextra-${i}\n%%EOF`)
    extraIds.push((await lib.importPDF(req.projectId, extraPath)).id)
  }
  assert.throws(
    () => engine.admit({ ...req, request: randomUUID(), mode: 'sample', sourceIds: extraIds.slice(0, 6) }),
    /invalid_request/,
  )
  const pilotJobs = engine.admit({ ...req, request: randomUUID(), mode: 'sample', sourceIds: extraIds.slice(0, 5) })
  assert.equal(pilotJobs.length, 5)
  assert.ok(pilotJobs[0].inputs.batchId)
  for (const job of pilotJobs) assert.equal(job.inputs.batchId, pilotJobs[0].inputs.batchId)
  await engine.idle()
  for (const job of pilotJobs) assert.equal(q.get(job.id).state, 'complete')

  // Single-doc sample gets a fresh batchId and pins the PDF reader alongside the other inputs.
  const [job] = engine.admit({ ...req, request: randomUUID(), mode: 'sample', sourceIds: [a.id] })
  const inputs = job.inputs
  assert.ok(inputs.batchId)
  assert.notEqual(inputs.batchId, pilotJobs[0].inputs.batchId)
  assert.equal(inputs.sourceRevisionId, a.id)
  assert.equal(inputs.generation, a.generation)
  assert.equal(inputs.sourceName, a.name)
  assert.equal(inputs.schemaRevisionId, req.schemaId)
  assert.deepEqual(inputs.schema, definition)
  assert.deepEqual(inputs.target, target)
  assert.equal(inputs.model, target.model)
  assert.equal(inputs.strategy, 'ARTICLE')
  assert.deepEqual(inputs.options, { strategy: 'article', reader: 'vision-v1' })
  assert.equal(inputs.replayKeyVersion, 4)
  assert.ok(inputs.selectionId)
  await engine.idle()
  assert.equal(q.get(job.id).state, 'complete')

  // Non-executable WIP drafts are rejected on all modes.
  const nullScope = lib.saveSchema(req.projectId, { ...definition, recordScope: null }).id
  const emptyFields = lib.saveSchema(req.projectId, { ...definition, schemaNodes: [] }).id
  const emptyGroup = lib.saveSchema(req.projectId, {
    ...definition,
    schemaNodes: [{ id: 'g', name: 'group', type: 'object', children: [] }],
  }).id
  const duplicateNames = lib.saveSchema(req.projectId, {
    ...definition,
    schemaNodes: [
      { id: 'f1', name: 'title', type: 'string' },
      { id: 'f2', name: 'title', type: 'string' },
    ],
  }).id
  const forbiddenKey = lib.saveSchema(req.projectId, {
    ...definition,
    schemaNodes: [{ id: 'f1', name: 'constructor', type: 'string' }],
  }).id
  for (const mode of ['single', 'sample', 'batch'] as const) {
    if (mode === 'batch') {
      for (const sid of [nullScope, emptyFields, emptyGroup, duplicateNames, forbiddenKey]) lib.approve(sid)
    }
    assert.throws(
      () => engine.admit({ ...req, request: randomUUID(), mode, sourceIds: [a.id], schemaId: nullScope }),
      /missing_scope/,
    )
    assert.throws(
      () => engine.admit({ ...req, request: randomUUID(), mode, sourceIds: [a.id], schemaId: emptyFields }),
      /invalid_schema/,
    )
    assert.throws(
      () => engine.admit({ ...req, request: randomUUID(), mode, sourceIds: [a.id], schemaId: emptyGroup }),
      /invalid_schema/,
    )
    assert.throws(
      () => engine.admit({ ...req, request: randomUUID(), mode, sourceIds: [a.id], schemaId: duplicateNames }),
      /duplicate/,
    )
    assert.throws(
      () => engine.admit({ ...req, request: randomUUID(), mode, sourceIds: [a.id], schemaId: forbiddenKey }),
      /invalid_schema/,
    )
  }
})
test('atomic batch, no cross-project sources, pin parameters and replay', async (t) => {
  const { q, lib, req, a, b, c, engine, db, starts } = await setup(t)
  lib.approve(req.schemaId)
  const refs = [a.id, b.id]
  for (const sourceIds of [[], [a.id, c.id], [a.id, a.id], [a.id, randomUUID()]])
    assert.throws(() => engine.admit({ ...req, sourceIds }))
  assert.throws(() => engine.admit({ ...req, mode: 'single' }))
  assert.equal(db.prepare('select count(*) n from job').get().n, 0)
  const jobs = engine.admit(req)
  assert.equal(jobs.length, 2)
  const ids = jobs.map((j) => j.id)
  assert.ok(jobs[0].inputs.batchId)
  assert.equal(jobs[0].inputs.batchId, jobs[1].inputs.batchId)
  assert.notEqual(jobs[0].inputs.selectionId, jobs[1].inputs.selectionId)
  assert.deepEqual(
    engine.admit(structuredClone(req)).map((j) => j.id),
    ids,
  )
  assert.throws(() => engine.admit({ ...req, target: updated }))
  req.target.model = 'changed'
  await engine.idle()
  assert.deepEqual(
    starts.map((j) => j.inputs.sourceRevisionId),
    refs,
  )
  for (const j of jobs) {
    assert.equal(q.get(j.id).state, 'complete')
    assert.equal(q.get(j.id).inputs.model, 'pinned')
  }
  assert.deepEqual(
    engine.admit({ ...req, target }).map((j) => j.id),
    ids,
  )
  assert.equal(db.prepare('select count(*) n from job').get().n, 2)
})
test('1-document batches always get distinct fresh batchIds so independent batches never collide', async (t) => {
  const { q, lib, req, a, b, engine } = await setup(t)
  lib.approve(req.schemaId)
  const [batch1] = engine.admit({ ...req, request: randomUUID(), mode: 'batch', sourceIds: [a.id] })
  const [batch2] = engine.admit({ ...req, request: randomUUID(), mode: 'batch', sourceIds: [b.id] })
  assert.ok(batch1.inputs.batchId)
  assert.ok(batch2.inputs.batchId)
  assert.notEqual(batch1.inputs.batchId, batch2.inputs.batchId)
  await engine.idle()
  assert.equal(q.get(batch1.id).state, 'complete')
  assert.equal(q.get(batch2.id).state, 'complete')
})
test('queued while active and independent pause/stop, no terminal replay', async (t) => {
  const { q, lib, req, engine, controls, starts } = await setup(t)
  lib.approve(req.schemaId)
  const [first, second] = engine.admit(req)
  await wait(() => starts.length)
  assert.equal(starts.length, 1)
  assert.equal(q.get(second.id).state, 'queued')
  engine.control(second.id, 'STOP')
  engine.control(first.id, 'PAUSE')
  await engine.idle()
  assert.deepEqual(controls, [[first.id, 'PAUSE']])
  assert.equal(q.get(first.id).state, 'paused')
  assert.equal(q.get(second.id).state, 'stopped')
  assert.throws(() => engine.resume(second.id, true))
  engine.resume(first.id, false)
  await engine.idle()
  assert.equal(q.get(first.id).state, 'complete')
  assert.equal(starts.length, 2)
})
test('drain while credential lookup pending, no provider work and admission blocked', async (t) => {
  const hold = Promise.withResolvers()
  let controlled = false
  const { q, lib, req, engine, starts } = await setup(t, async (job, q) => {
    await hold.promise
    if (q.get(job.id).intent !== 'RUN') {
      q.finish(job)
      return { finished: Promise.resolve(), control() {} }
    }
    const { resolve, promise } = Promise.withResolvers()
    return {
      finished: promise,
      control() {
        controlled = true
        q.finish(job)
        resolve()
      },
    }
  })
  lib.approve(req.schemaId)
  const jobs = engine.admit(req)
  await wait(() => starts.length)
  const done = engine.drain()
  assert.throws(() => engine.admit({ ...req, request: randomUUID() }))
  assert.equal(q.get(jobs[0].id).intent, 'PAUSE')
  hold.resolve()
  await done
  assert.equal(starts.length, 1)
  for (const j of jobs) assert.equal(q.get(j.id).intent, 'PAUSE')
  assert.throws(() => engine.resume(jobs[0].id, false))
  engine.reopen()
  assert.equal(controlled, false)
})
test('drain active waits until persisted, no remaining worker', async (t) => {
  const { q, lib, req, engine, controls, starts } = await setup(t)
  lib.approve(req.schemaId)
  const jobs = engine.admit(req)
  await wait(() => starts.length)
  await engine.drain()
  assert.deepEqual(controls, [[jobs[0].id, 'PAUSE']])
  assert.equal(q.get(jobs[0].id).state, 'paused')
  assert.equal(q.get(jobs[1].id).intent, 'PAUSE')
  assert.equal(starts.length, 1)
})
test('unknown call requires confirmation, explicit rebind same job and replay', async (t) => {
  const { q, lib, req, engine } = await setup(t, async (job, q) => {
    if (job.epoch === 1) {
      q.calling(job, 'unknown')
      q.finish(job, 'failed')
    } else q.publish(job, 1, answer, true)
    return { finished: Promise.resolve(), control() {} }
  })
  lib.approve(req.schemaId)
  const jobs = engine.admit(req)
  await engine.idle()
  const id = jobs[0].id
  assert.equal(q.get(id).state, 'failed')
  assert.throws(() => engine.resume(id, false))
  const incompatible = { ...updated, provider: 'vllm', baseUrl: 'http://localhost/v1', model: 'NuExtract3' }
  const before = q.get(id)
  assert.throws(() => engine.resume(id, true, incompatible), /vision_unsupported/)
  assert.deepEqual(q.unknown(id), ['unknown'])
  assert.deepEqual(q.get(id), before)
  engine.resume(id, true, updated)
  await engine.idle()
  assert.equal(q.get(id).state, 'complete')
  assert.equal(q.get(id).epoch, 2)
  assert.equal(q.get(id).inputs.model, updated.model)
  assert.equal(q.get(jobs[1].id).inputs.model, target.model)
  assert.notEqual(q.get(id).inputs.selectionId, jobs[0].inputs.selectionId)
  assert.equal(engine.admit(req)[0].id, id)
})
test('one failure does not block batch, safe error', async (t) => {
  let num = 0
  const { q, lib, db, req, engine } = await setup(t, async (job, q) => {
    if (++num === 1) throw Error('do not publish raw secret')
    q.publish(job, 1, answer, true)
    return { finished: Promise.resolve(), control() {} }
  })
  lib.approve(req.schemaId)
  const [a, b] = engine.admit(req)
  await engine.idle()
  assert.equal(q.get(a.id).state, 'failed')
  assert.equal(q.get(b.id).state, 'complete')
  assert.doesNotMatch(db.prepare('select error from job where id=?').get(a.id).error, /secret/)
})
test('failed save rejects drain even after worker released; retry exit allowed', async (t) => {
  const { q, lib, req, engine, starts } = await setup(t, async (job, q) => {
    const { reject, promise } = Promise.withResolvers()
    return {
      finished: promise,
      control() {
        q.finish(job, 'save_failed')
        reject(Error('save_failed'))
      },
    }
  })
  lib.approve(req.schemaId)
  const [a] = engine.admit(req)
  await wait(() => starts.length)
  await assert.rejects(engine.drain())
  assert.equal(q.get(a.id).state, 'paused')
  await engine.drain()
})
test('switching Article readers preserves the admitted object splitting policy', () => {
  const full = {
    context: 'full', context_tokens: 12288, overlap_passages: 0, grounding: 'semantic',
    reading: 'source_spans', document_overflow: 'batches', batches_version: 2, row_blocks: 'auto',
  }
  const bounded = {
    context: 'bounded', context_tokens: 12288, overlap_passages: 0, grounding: 'semantic',
    document_overflow: 'batches',
  }
  const arithmetic = { recordDescription: 'Report', schemaNodes: [
    { id: 'amount', name: 'amount', type: 'integer' as const, calculation: 'difference' as const, evidencePolicy: 'derived' as const },
  ] }
  for (const policy of [{}, { object_batches: 'split' }]) {
    const previous = { strategy: 'article', article: { ...full, ...policy } }
    const next = buildValidatedOptions('ARTICLE', previous, { article: bounded }, null, target)
    assert.doesNotThrow(() => checkCalculationReader(arithmetic, previous))
    assert.throws(() => checkCalculationReader(arithmetic, next), /invalid_extraction_method/)
    assert.deepEqual(next, { strategy: 'article', article: { ...bounded, ...policy } })
    assert.deepEqual(buildValidatedOptions('ARTICLE', next, { article: full }, null, target), previous)
  }
})

test('new jobs pin the PDF reader while historical v12/v13 and Article selections keep their own reader', async (t) => {
  const articleLegacy = {
    strategy: 'article',
    article: {
      context: 'full',
      context_tokens: 12288,
      overlap_passages: 0,
      grounding: 'semantic',
      grounding_overflow: 'windows',
      reading: 'source_spans',
      document_overflow: 'batches',
    },
  }
  const articleV2WithoutRowBlocks = {
    strategy: 'article',
    article: { ...articleLegacy.article, batches_version: 2 },
  }
  const articleV2 = {
    strategy: 'article',
    article: { ...articleV2WithoutRowBlocks.article, row_blocks: 'auto' },
  }
  const catalogV12 = { strategy: 'catalog', unified: { defaults: 12, entry_version: 12 } }
  const catalogV13 = { strategy: 'catalog', unified: { defaults: 12, entry_version: 13 } }

  const draft = { article: articleLegacy.article }
  const current = { ...articleV2, article: { ...articleV2.article, object_batches: 'split' } }
  for (const strategy of ['ARTICLE', 'CATALOG'] as const) {
    const expected = { strategy: strategy.toLowerCase(), reader: 'vision-v1' }
    assert.deepEqual(buildValidatedOptions(strategy, undefined, undefined, 2, target), expected)
    assert.deepEqual(buildValidatedOptions(strategy, expected, { reader: 'vision-v1' }, null, target), expected)
    assert.equal(supportedOptions(strategy, expected), true)
    assert.equal(supportedOptions(strategy, { ...expected, ...draft }), false)
    assert.equal(supportedOptions(strategy, { ...expected, reader: 'unknown' }), false)
    assert.equal(supportedOptions(strategy, { ...expected, start_page: 2 }), false)
    assert.throws(() => buildValidatedOptions(strategy, undefined, draft, null, target), /selection_invalid/)
    assert.throws(() => buildValidatedOptions(strategy, undefined, { unified: catalogV13.unified }, null, target), /selection_invalid/)
  }
  assert.throws(() => buildValidatedOptions('ARTICLE', articleLegacy, { ...draft, reader: 'vision-v1' }, null, target),
    /selection_invalid/)
  for (const previous of [articleLegacy, articleV2WithoutRowBlocks, articleV2, current]) {
    // Editing a display setting must not change the reader or its replay binding.
    assert.deepEqual(buildValidatedOptions('ARTICLE', previous, draft, 4, target), { ...previous, start_page: 4 })
    assert.deepEqual(buildValidatedOptions('ARTICLE', previous, { article: articleV2.article }, null, target), previous)
  }
  assert.equal(supportedOptions('ARTICLE', articleV2), true)
  assert.equal(supportedOptions('ARTICLE', articleV2WithoutRowBlocks), true)
  assert.equal(supportedOptions('ARTICLE', articleLegacy), true)
  assert.equal(supportedOptions('ARTICLE', { strategy: 'article', article: { ...articleLegacy.article, batches_version: 1 } }), false)
  assert.equal(supportedOptions('ARTICLE', { strategy: 'article', article: { ...articleV2.article, batches_version: 1 } }), false)
  assert.equal(supportedOptions('ARTICLE', { strategy: 'article', article: { ...articleLegacy.article, batches_version: 3 } }), false)
  assert.equal(supportedOptions('ARTICLE', { strategy: 'article', article: { ...articleV2.article, batches_version: 3 } }), false)
  assert.equal(supportedOptions('ARTICLE', { strategy: 'article', article: { ...articleLegacy.article, row_blocks: 'auto' } }), false)
  assert.equal(supportedOptions('ARTICLE', { strategy: 'article', article: { ...articleV2.article, row_blocks: 'manual' } }), false)
  assert.equal(supportedOptions('ARTICLE', { strategy: 'article', article: { ...articleLegacy.article, reading: 'source_batch' } }), false)
  assert.equal(supportedOptions('ARTICLE', { strategy: 'article', article: { ...articleV2.article, reading: 'source_batch' } }), false)
  assert.equal(supportedOptions('ARTICLE', { ...articleV2, article: { ...articleV2.article, row_blocks: null } }), false)
  assert.equal(supportedOptions('ARTICLE', catalogV13), false)

  assert.equal(supportedOptions('CATALOG', catalogV13), true)
  assert.deepEqual(buildValidatedOptions('CATALOG', catalogV13, { unified: { defaults: 12 } }, null, target), catalogV13)
  assert.equal(supportedOptions('CATALOG', { strategy: 'catalog', unified: { ...catalogV12.unified, document_links: 'lexical' } }), false)
  assert.equal(supportedOptions('CATALOG', catalogV12), true)
  assert.equal(supportedOptions('CATALOG', { strategy: 'catalog', unified: { defaults: 12, entry_version: 11 } }), false)
  assert.equal(supportedOptions('CATALOG', { strategy: 'catalog', unified: { defaults: 12, entry_version: 14 } }), false)
  assert.equal(supportedOptions('CATALOG', { strategy: 'catalog', unified: { defaults: 12 } }), false)
  assert.equal(supportedOptions('CATALOG', articleV2), false)

  const { q, lib, db, req, a, engine, starts } = await setup(t)
  lib.approve(req.schemaId)
  const [legacyJob] = engine.admit({ ...req, sourceIds: [a.id], mode: 'single' })
  await engine.idle()
  assert.equal(q.get(legacyJob.id).state, 'complete')

  // Simulate resuming a historical Desktop archive pinned before Phase 3C (batches_version: 2, without row_blocks).
  const currentJob = q.get(legacyJob.id)
  const v2WithoutRowBlocksInputs = { ...currentJob.inputs, replayKeyVersion: 3, options: articleV2WithoutRowBlocks }
  db.prepare('UPDATE selection SET inputs=? WHERE job=? AND id=?').run(
    JSON.stringify(v2WithoutRowBlocksInputs),
    legacyJob.id,
    currentJob.inputs.selectionId,
  )
  db.prepare("UPDATE job SET state='paused', intent='PAUSE' WHERE id=?").run(legacyJob.id)
  engine.resume(legacyJob.id, false)
  await engine.idle()
  assert.equal(q.get(legacyJob.id).state, 'complete')
  assert.equal(starts.length, 2)

  // Simulate resuming a historical Desktop archive pinned before PR #511 (without batches_version and row_blocks).
  const pausedInputs = { ...currentJob.inputs, replayKeyVersion: 3, options: articleLegacy }
  db.prepare('UPDATE selection SET inputs=? WHERE job=? AND id=?').run(
    JSON.stringify(pausedInputs),
    legacyJob.id,
    currentJob.inputs.selectionId,
  )
  db.prepare("UPDATE job SET state='paused', intent='PAUSE' WHERE id=?").run(legacyJob.id)
  engine.resume(legacyJob.id, false)
  await engine.idle()
  assert.equal(q.get(legacyJob.id).state, 'complete')
  assert.equal(starts.length, 3)

  // Tampered/incompatible options must still be rejected before starting a worker.
  const resumedJob = q.get(legacyJob.id)
  const tamperedInputs = {
    ...resumedJob.inputs,
    options: { strategy: 'article', article: { ...articleV2.article, batches_version: 3 } },
  }
  db.prepare('UPDATE selection SET inputs=? WHERE job=? AND id=?').run(
    JSON.stringify(tamperedInputs),
    legacyJob.id,
    resumedJob.inputs.selectionId,
  )
  db.prepare("UPDATE job SET state='paused', intent='PAUSE' WHERE id=?").run(legacyJob.id)
  engine.resume(legacyJob.id, false)
  await engine.idle()
  assert.equal(q.get(legacyJob.id).state, 'failed')
  assert.equal(db.prepare('select error from job where id=?').get(legacyJob.id).error, 'source_changed')
  assert.equal(starts.length, 3)
})

test('admit enforces Current Schema Revision with stale_schema while existing runs remain resumable', async (t) => {
  const { q, lib, db, req, a, b, engine, starts } = await setup(t)
  const rev1Id = req.schemaId
  lib.approve(rev1Id)

  // Admit a job pinned to R1 and pause it before saving R2.
  const [pausedJob] = engine.admit({ ...req, request: randomUUID(), mode: 'single', sourceIds: [a.id] })
  await engine.idle()
  assert.equal(q.get(pausedJob.id).state, 'complete')
  db.prepare("UPDATE job SET state='paused', intent='PAUSE' WHERE id=?").run(pausedJob.id)

  // Save unapproved R2 on the same extraction schema -> R1 is no longer current.
  const rev2 = lib.saveSchema(req.projectId, {
    ...definition,
    recordDescription: 'Updated document v2',
  })
  for (const mode of ['batch', 'single', 'sample'] as const) {
    assert.throws(
      () => engine.admit({ ...req, request: randomUUID(), mode, sourceIds: [b.id], schemaId: rev1Id }),
      /stale_schema/,
      `stale R1 must be rejected on ${mode} when unapproved R2 exists`,
    )
  }

  // Approve R2 -> R1 is still stale; R2 is current and accepted.
  lib.approve(rev2.id)
  for (const mode of ['batch', 'single', 'sample'] as const) {
    assert.throws(
      () => engine.admit({ ...req, request: randomUUID(), mode, sourceIds: [b.id], schemaId: rev1Id }),
      /stale_schema/,
      `stale R1 must be rejected on ${mode} when approved R2 exists`,
    )
  }
  const [r2Job] = engine.admit({ ...req, request: randomUUID(), mode: 'batch', sourceIds: [b.id], schemaId: rev2.id })
  await engine.idle()
  assert.equal(q.get(r2Job.id).state, 'complete')

  // Resuming the previously admitted job pinned to R1 still succeeds.
  engine.resume(pausedJob.id, false)
  await engine.idle()
  assert.equal(q.get(pausedJob.id).state, 'complete')
  assert.equal(starts.length, 3)
})

test('Engine pins Codex auth epoch and shared account pin across multi-document pilot admission (#3)', async (t) => {
  const { q, lib, req, a, b } = await setup(t)
  const codexTarget = {
    id: randomUUID(),
    provider: 'codex-cli' as const,
    model: 'gpt-5',
    baseUrl: 'codex://local',
    credential: 'none' as const,
    contextTokens: 128_000,
    maxTokens: 8192,
  }
  let codexEpoch = 0
  const startedDocs: Array<{ sourceRevisionId: string; pinEpoch?: number; pinFp?: string }> = []
  const engine = new Engine(
    q,
    lib,
    async (job, _source, _signal, codexPin) => {
      startedDocs.push({
        sourceRevisionId: job.inputs.sourceRevisionId,
        pinEpoch: codexPin?.codexAuthEpoch,
        pinFp: codexPin?.codexAccountPin.fingerprint,
      })
      if (startedDocs.length === 1 && codexPin) {
        // Doc 1 populates shared account fingerprint; meanwhile the researcher switches Codex accounts!
        codexPin.codexAccountPin.fingerprint = 'a'.repeat(64)
        codexEpoch = 1
      }
      return {
        finished: Promise.resolve().then(() => {
          const snap = {
            snapshot: {
              values: [],
              records: [{ id: 'r1' }],
              coverage: { processingComplete: true, sourceGeneration: job.inputs.generation },
            },
            answers: {},
          }
          q.publish(job, 1, snap, true)
        }),
        control() {},
      }
    },
    () => codexEpoch,
  )

  const [doc1, doc2] = engine.admit({
    ...req,
    request: randomUUID(),
    mode: 'sample',
    sourceIds: [a.id, b.id],
    target: codexTarget,
  })
  await engine.idle()

  assert.equal(q.get(doc1.id).state, 'complete')
  assert.equal(q.get(doc2.id).state, 'failed')
  assert.equal(q.db.prepare('SELECT error FROM job WHERE id=?').get(doc2.id)?.error, 'connection_changed')
  assert.equal(startedDocs.length, 1, 'doc 2 MUST NOT invoke run() after Codex auth epoch changed during doc 1')

  // Explicit user resume of doc 2 binds a fresh Codex pin at epoch 1 and succeeds.
  engine.resume(doc2.id, false)
  await engine.idle()
  assert.equal(q.get(doc2.id).state, 'complete')
  assert.equal(startedDocs.length, 2)
  assert.equal(startedDocs[1]!.pinEpoch, 1)
  assert.equal(startedDocs[1]!.pinFp, undefined)
})

test('Engine shares HTTP admissionPin across multi-document batch so external credential rotation aborts Doc 2, and clears pins immediately on STOP/PAUSE (#3, #16)', async (t) => {
  const { q, lib, a, b, req } = await setup(t)
  const httpTarget = {
    id: randomUUID(),
    provider: 'openai' as const,
    model: 'gpt-4o',
    baseUrl: 'https://api.openai.com/v1',
    credential: 'remembered' as const,
    contextTokens: 128000,
    maxTokens: 8192,
  }
  let liveKey = 'sk-batch-key-A'
  const usedKeys: string[] = []
  const engine = new Engine(
    q,
    lib,
    async (job, _source, _signal, admissionPin) => {
      const baseConfig: ModelConfig = {
        providerId: httpTarget.provider,
        id: httpTarget.model,
        baseUrl: httpTarget.baseUrl,
        contextTokens: httpTarget.contextTokens,
        maxTokens: httpTarget.maxTokens,
        apiKey: liveKey,
      }
      if (admissionPin) {
        if (admissionPin.initialConfig) {
          if (!sameModelConfig(baseConfig, admissionPin.initialConfig)) {
            throw Error('connection_changed')
          }
        } else {
          admissionPin.initialConfig = baseConfig
        }
      }
      usedKeys.push(liveKey)
      // Simulate external OS-keychain rotation from key A to key B while Doc 1 runs.
      if (usedKeys.length === 1) liveKey = 'sk-batch-key-B'
      return {
        finished: Promise.resolve().then(() => {
          q.publish(
            job,
            1,
            {
              snapshot: {
                values: [],
                records: [{ id: 'r1' }],
                coverage: { processingComplete: true, sourceGeneration: job.inputs.generation },
              },
              answers: {},
            },
            true,
          )
        }),
        control() {},
      }
    },
  )

  // #3: 2-doc batch with remembered HTTP credential aborts Doc 2 with connection_changed when key rotates A -> B during Doc 1.
  const [doc1, doc2] = engine.admit({
    ...req,
    request: randomUUID(),
    mode: 'sample',
    sourceIds: [a.id, b.id],
    target: httpTarget,
  })
  await engine.idle()
  assert.equal(q.get(doc1.id).state, 'complete')
  assert.equal(q.get(doc2.id).state, 'failed')
  assert.equal(q.db.prepare('SELECT error FROM job WHERE id=?').get(doc2.id)?.error, 'connection_changed')
  assert.deepEqual(usedKeys, ['sk-batch-key-A'], 'Doc 2 MUST NOT run under rotated key B')
  assert.equal(engine.activeAdmissionPinCount, 0, 'completed/failed jobs clear admissionPins')

  // Explicit user resume of Doc 2 binds fresh pin under key B and succeeds.
  engine.resume(doc2.id, false)
  await engine.idle()
  assert.equal(q.get(doc2.id).state, 'complete')
  assert.deepEqual(usedKeys, ['sk-batch-key-A', 'sk-batch-key-B'])
  assert.equal(engine.activeAdmissionPinCount, 0)

  // #16: Stopping or pausing queued batch members via control() immediately deletes their admissionPins.
  const hold = Promise.withResolvers<void>()
  const firstStarted = Promise.withResolvers<void>()
  const stopEngine = new Engine(q, lib, async () => {
    firstStarted.resolve()
    return {
      finished: hold.promise,
      control(intent) {
        if (intent === 'STOP' || intent === 'PAUSE') hold.resolve()
      },
    }
  })
  const [q1, q2] = stopEngine.admit({
    ...req,
    request: randomUUID(),
    mode: 'sample',
    sourceIds: [a.id, b.id],
    target: httpTarget,
  })
  assert.equal(stopEngine.activeAdmissionPinCount, 2)
  await firstStarted.promise
  stopEngine.control(q2.id, 'STOP')
  assert.equal(q.get(q2.id).state, 'stopped')
  assert.equal(stopEngine.activeAdmissionPinCount, 1, 'stopping queued job q2 MUST immediately evict its admissionPin')
  stopEngine.control(q1.id, 'STOP')
  await stopEngine.idle()
  assert.equal(q.get(q1.id).state, 'stopped')
  assert.equal(stopEngine.activeAdmissionPinCount, 0, 'stopping active job q1 MUST evict its admissionPin once finished')
})

test('Engine evicts admissionPins on drain (including failed drain), pruneAdmissionPins after project delete, and evictConnectionPins (#10)', async (t) => {
  const { q, lib, a, b, req } = await setup(t)
  const httpTarget = {
    id: randomUUID(),
    provider: 'openai' as const,
    model: 'gpt-4o',
    baseUrl: 'https://api.openai.com/v1',
    credential: 'remembered' as const,
    contextTokens: 128000,
    maxTokens: 8192,
  }
  const initialConfig: ModelConfig = {
    providerId: 'openai',
    id: 'gpt-4o',
    baseUrl: 'https://api.openai.com/v1',
    contextTokens: 128000,
    maxTokens: 8192,
    apiKey: 'sk-evict-me-123',
  }

  // 1. Drain pauses queued jobs and evicts ALL admissionPins even when the active worker rejects with save_failed.
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const drainEngine = new Engine(q, lib, async () => {
    started.resolve()
    return {
      finished: release.promise.then(() => { throw Error('save_failed') }),
      control() { release.resolve() },
    }
  })
  drainEngine.admit({ ...req, request: randomUUID(), mode: 'sample', sourceIds: [a.id, b.id], target: httpTarget }, initialConfig)
  assert.equal(drainEngine.activeAdmissionPinCount, 2)
  await started.promise
  await assert.rejects(drainEngine.drain(), /save_failed/)
  assert.equal(drainEngine.activeAdmissionPinCount, 0, 'unsuccessful drain MUST STILL evict paused/queued admissionPins')

  // 2. evictConnectionPins removes pins for a forgotten connection immediately.
  const hold2 = Promise.withResolvers<void>()
  const started2 = Promise.withResolvers<void>()
  const connEngine = new Engine(q, lib, async () => {
    started2.resolve()
    return { finished: hold2.promise, control() { hold2.resolve() } }
  })
  // Clear prior jobs before admitting fresh ones on a/b.
  for (const row of q.db.prepare('SELECT id FROM job').all()) q.command(String(row.id), 'STOP')
  const [c1, c2] = connEngine.admit({ ...req, request: randomUUID(), mode: 'sample', sourceIds: [a.id, b.id], target: httpTarget }, initialConfig)
  await started2.promise
  assert.equal(connEngine.activeAdmissionPinCount, 2)
  connEngine.evictConnectionPins(httpTarget.id)
  assert.equal(connEngine.activeAdmissionPinCount, 0, 'evictConnectionPins MUST clear pins for forgotten connection immediately')
  connEngine.control(c2.id, 'STOP')
  connEngine.control(c1.id, 'STOP')
  await connEngine.idle()

  // 3. pruneAdmissionPins immediately clears pins after direct SQLite project deletion.
  const hold4 = Promise.withResolvers<void>()
  const started4 = Promise.withResolvers<void>()
  const delEngine2 = new Engine(q, lib, async () => {
    started4.resolve()
    return { finished: hold4.promise, control() { hold4.resolve() } }
  })
  delEngine2.admit({ ...req, request: randomUUID(), mode: 'sample', sourceIds: [a.id, b.id], target: httpTarget }, initialConfig)
  await started4.promise
  assert.equal(delEngine2.activeAdmissionPinCount, 2)
  // Delete queued doc b directly via SQLite (mirroring cascade delete on project removal) and prune.
  const delRes = q.db.prepare("DELETE FROM job WHERE project=? AND state='queued'").run(req.projectId)
  assert.equal(delRes.changes, 1)
  delEngine2.pruneAdmissionPins()
  assert.equal(delEngine2.activeAdmissionPinCount, 1, 'pruneAdmissionPins MUST evict pins for SQLite-deleted queued jobs')
  hold4.resolve()
  await delEngine2.idle()
  assert.equal(delEngine2.activeAdmissionPinCount, 0)
})

test('Engine preserves context_exceeded from preflight probe instead of reporting provider_unavailable (Round 20 #13)', async (t) => {
  const { q, db, lib, a, req } = await setup(t)
  const ctxEngine = new Engine(q, lib, async () => {
    throw Error('context_exceeded')
  })
  const [job] = ctxEngine.admit({ ...req, request: randomUUID(), mode: 'single', sourceIds: [a.id] })
  await ctxEngine.idle()
  const finished = q.get(job.id)
  assert.equal(finished.state, 'failed')
  assert.equal((db.prepare('SELECT error FROM job WHERE id=?').get(job.id) as { error: string }).error, 'context_exceeded')
})

test('P3 R1 #6: Engine.admit enforces BATCH_EXTRACTION_SELECTION_LIMIT (50) for batch mode', async (t) => {
  const { lib, req, engine } = await setup(t)
  lib.approve(req.schemaId)
  const tooMany = Array.from({ length: 51 }, () => randomUUID())
  assert.throws(
    () => engine.admit({ ...req, request: randomUUID(), mode: 'batch', sourceIds: tooMany }),
    /invalid_batch_selection/,
  )
})

test('P3 R1 #13: Engine tracks active document during post-complete shutdown and continues draining queued jobs if a finished job row disappears', async (t) => {
  const { q, db, lib, a, b, req } = await setup(t)
  lib.approve(req.schemaId)
  const completedPublished = Promise.withResolvers<void>()
  const releaseShutdown = Promise.withResolvers<void>()
  const ran: string[] = []
  const eng = new Engine(q, lib, async (job) => {
    ran.push(job.id)
    if (ran.length === 1) {
      // Simulate real worker: publish final checkpoint (marks job complete in SQLite) BEFORE Python closes!
      q.publish(job, 1, answer, true)
      completedPublished.resolve()
      return { finished: releaseShutdown.promise, control() {} }
    }
    q.publish(job, 1, answer, true)
    return { finished: Promise.resolve(), control() {} }
  })

  const [j1, j2] = eng.admit({ ...req, request: randomUUID(), mode: 'batch', sourceIds: [a.id, b.id] })
  await completedPublished.promise
  assert.equal(q.get(j1.id).state, 'complete')
  assert.equal(
    eng.isDocumentActive(a.documentId),
    true,
    'Engine MUST report document active until worker finishes shutting down (#13)',
  )
  assert.equal(eng.isProjectActive(req.projectId), true)

  // Even if the completed job row disappears during worker shutdown, Engine MUST NOT strand j2!
  db.prepare('DELETE FROM job WHERE id=?').run(j1.id)
  releaseShutdown.resolve()
  await eng.idle()
  assert.equal(eng.isDocumentActive(a.documentId), false)
  assert.equal(q.get(j2.id).state, 'complete', 'remaining queued job j2 MUST run to completion instead of stranding (#13)')
})


test('incomplete initial uploads stay readable but cannot dispatch any extraction', async t => {
  const { db, q, lib, root, file } = fixture(t)
  const projectId = lib.create('Recovery').id
  const schemaId = lib.saveSchema(projectId, definition).id
  const good = await lib.importPDF(projectId, file)
  appendFileSync(file, '#2')
  const partial = await new Library(q, root, makeParse(db, undefined, [2])).importPDF(projectId, file)
  assert.equal(lib.markdown(partial.id, 2).complete, false)
  let starts = 0
  const engine = new Engine(q, lib, async () => { starts++; throw Error('unexpected dispatch') })
  const req = { projectId, schemaId, target, request: randomUUID(), sourceIds: [good.id, partial.id] }
  assert.throws(() => engine.admit({ ...req, mode: 'single', sourceIds: [partial.id] }), /source_incomplete/)
  assert.throws(() => engine.admit({ ...req, mode: 'sample' }), /source_incomplete/)
  lib.approve(schemaId)
  assert.throws(() => engine.admit({ ...req, mode: 'batch' }), /source_incomplete/)
  assert.equal(db.prepare('SELECT count(*) n FROM job').get().n, 0)
  const options = buildValidatedOptions('ARTICLE', undefined, undefined, null, target)
  const members = [good, partial].map(source => ({
    sourceDocumentId: source.documentId, sourceRevisionId: source.id, sourceName: source.name,
    sourceSha256: source.sha256, sourceDigest: source.digest, generation: source.generation,
    incompletePages: source.info.incompletePages,
  }))
  for (const trial of [true, false]) {
    assert.throws(() => engine.admitBatch({
      projectId, batchId: randomUUID(), schemaRevisionId: schemaId, strategy: 'ARTICLE', trial,
      selectionDigest: 'a'.repeat(64), createdAt: new Date().toISOString(), target, options,
      startPage: null, catalogConcurrency: 1, schema: definition, members,
    }), /source_incomplete/)
  }
  assert.equal(db.prepare('SELECT count(*) n FROM job').get().n, 0)
  const legacy = q.admit(randomUUID(), {
    ...members[1], projectId, selectionId: randomUUID(), schemaRevisionId: schemaId,
    target, model: target.model, options: { strategy: 'article', article: REFERENCE_ARTICLE },
    replayKeyVersion: 3, strategy: 'ARTICLE', schema: lib.schema(schemaId).definition,
  })
  engine.reopen()
  await engine.idle()
  assert.equal(q.get(legacy.id).error, 'source_incomplete')
  assert.throws(() => engine.resume(legacy.id, false), /source_incomplete/)
  assert.equal(starts, 0)
  const recovered = await lib.reprocess(partial.id, true)
  assert.deepEqual(recovered.info.incompletePages, [])
  assert.equal(lib.sourceByDocument(projectId, partial.documentId).id, recovered.id)
})
