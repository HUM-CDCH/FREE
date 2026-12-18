import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { definition, fixture } from './archive.mts'

import { setTimeout as delay } from 'node:timers/promises'
import { Engine, supportedOptions } from '../src/engine.ts'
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
test('unapproved sample only, fixed source and schema', async (t) => {
  const { q, lib, req, a, engine } = await setup(t)
  assert.throws(() => engine.admit(req))
  req.sourceIds = [a.id]
  req.mode = 'single'
  assert.throws(() => engine.admit(req))
  req.mode = 'sample'
  const [job] = engine.admit(req)
  const inputs = job.inputs
  assert.equal(inputs.sourceRevisionId, a.id)
  assert.equal(inputs.generation, a.generation)
  assert.equal(inputs.sourceName, a.name)
  assert.equal(inputs.schemaRevisionId, req.schemaId)
  assert.deepEqual(inputs.schema, definition)
  assert.deepEqual(inputs.target, target)
  assert.equal(inputs.model, target.model)
  assert.equal(inputs.strategy, 'ARTICLE')
  assert.deepEqual(inputs.options, {
    strategy: 'article',
    article: {
      context: 'full',
      context_tokens: 12288,
      overlap_passages: 0,
      grounding: 'semantic',
      grounding_overflow: 'windows',
      reading: 'source_spans',
      document_overflow: 'batches',
      batches_version: 2,
      row_blocks: 'auto',
    },
  })
  assert.ok(inputs.selectionId)
  await engine.idle()
  assert.equal(q.get(job.id).state, 'complete')
})
test('atomic batch, no cross-project sources, pin parameters and replay', async (t) => {
  const { q, lib, req, a, b, c, engine, db, starts } = await setup(t)
  lib.approve(req.schemaId)
  const refs = [a.id, b.id]
  for (const sourceIds of [[], [a.id, c.id], [a.id, a.id], [a.id, randomUUID()]])
    assert.throws(() => engine.admit({ ...req, sourceIds }))
  assert.throws(() => engine.admit({ ...req, mode: 'sample' }))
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
test('supportedOptions accepts current v13/v2 and historical v12/article pins and rejects tampered options', async (t) => {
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
  assert.equal(supportedOptions('ARTICLE', catalogV13), false)

  assert.equal(supportedOptions('CATALOG', catalogV13), true)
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
  const v2WithoutRowBlocksInputs = { ...currentJob.inputs, options: articleV2WithoutRowBlocks }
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
  const pausedInputs = { ...currentJob.inputs, options: articleLegacy }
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
