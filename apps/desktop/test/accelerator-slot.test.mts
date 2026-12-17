import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { AcceleratorSlot } from '../src/accelerator-slot.ts'
import { backup, migrate } from '../src/archive.ts'
import { Library, projectSourceInfo } from '../src/library.ts'
import { Preparation } from '../src/preparation.ts'
import { fixture } from './archive.mts'

test('AcceleratorSlot serializes in strict FIFO order and ignores double release', async () => {
  const slot = new AcceleratorSlot()
  assert.equal(slot.busy, false)
  assert.equal(slot.queued, 0)

  const order: string[] = []
  const r1 = await slot.acquire()
  assert.equal(slot.busy, true)
  order.push('a-start')

  const p2 = slot.run(async () => {
    order.push('b-start')
    await tick()
    order.push('b-end')
    return 'b'
  })
  const p3 = slot.run(async () => {
    order.push('c-start')
    return 'c'
  })
  assert.equal(slot.queued, 2)
  assert.equal(slot.tryAcquire(), null)

  // Double release on r1 must not hand off twice or release b's slot.
  order.push('a-end')
  r1()
  r1()

  const [b, c] = await Promise.all([p2, p3])
  assert.equal(b, 'b')
  assert.equal(c, 'c')
  assert.deepEqual(order, ['a-start', 'a-end', 'b-start', 'b-end', 'c-start'])
  assert.equal(slot.busy, false)
  assert.equal(slot.queued, 0)
})

test('AcceleratorSlot supports aborting queued waiters without breaking subsequent waiters', async () => {
  const slot = new AcceleratorSlot()
  const r1 = await slot.acquire()
  const ac = new AbortController()
  const p2 = slot.acquire(ac.signal)
  const p3 = slot.acquire()
  assert.equal(slot.queued, 2)

  ac.abort()
  await assert.rejects(p2, /cancelled/)
  assert.equal(slot.queued, 1)

  const preAborted = new AbortController()
  preAborted.abort()
  await assert.rejects(slot.acquire(preAborted.signal), /cancelled/)

  r1()
  const r3 = await p3
  assert.equal(slot.busy, true)
  assert.equal(slot.queued, 0)
  r3()
  assert.equal(slot.busy, false)
})

const spec = {
  format: 'free-cuda-1',
  target: process.platform === 'win32' ? 'win-amd64-cpython-313' : 'linux-x86_64-cpython-313',
  repo: 'example/component',
  revision: 'f'.repeat(40),
  tree: 'a'.repeat(64),
  lock: 'b'.repeat(64),
  sha256: 'c'.repeat(64),
  name: 'runtime.zip',
  size: 10,
  expanded: 20,
}

test(
  'AcceleratorSlot blocks CUDA remove and verify while an accelerated conversion is active',
  { skip: process.arch !== 'x64' || !['win32', 'linux'].includes(process.platform) },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'free-slot-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const site = join(dir, spec.revision, 'example--component', spec.tree)
    mkdirSync(site, { recursive: true })
    writeFileSync(join(site, 'file.py'), 'pass')

    const slot = new AcceleratorSlot()
    const p = new Preparation(
      dir,
      async () => {},
      JSON.stringify(spec),
      async () => {},
      async () => true,
      slot,
    )

    const release = await slot.acquire()
    assert.throws(() => p.remove('cuda'), /download_busy/)
    assert.throws(() => p.verify('cuda'), /download_busy/)
    release()

    assert.deepEqual(await p.verify('cuda'), { kind: 'cuda', valid: true })
    p.remove('cuda')
    assert.equal(p.runtime, null)

    // CUDA start() install waits for active slot and aborts cleanly on cancel().
    let installedCount = 0
    const p2 = new Preparation(
      dir,
      async () => {
        mkdirSync(join(dir, spec.revision, 'example--component'), { recursive: true })
      },
      JSON.stringify(spec),
      async () => {
        installedCount++
        mkdirSync(site, { recursive: true })
      },
      async () => true,
      slot,
    )
    const hold = await slot.acquire()
    p2.start({ kind: 'cuda', revision: spec.revision })
    await tick()
    assert.equal(installedCount, 0)
    assert.equal(slot.queued, 1)
    p2.cancel()
    await p2.finish()
    assert.equal(p2.read()?.state, 'cancelled')
    assert.equal(installedCount, 0)
    assert.equal(slot.queued, 0)

    p2.start({ kind: 'cuda', revision: spec.revision })
    await tick()
    assert.equal(installedCount, 0)
    hold()
    await p2.finish()
    assert.equal(p2.read()?.state, 'ready')
    assert.equal(installedCount, 1)
  },
)

test('projectSourceInfo strips hardware metadata and keeps only approved provenance fields', () => {
  const projected = projectSourceInfo({
    generation: 'gen-1',
    digest: 'a'.repeat(64),
    layout: { model: 'heron', version: 'v1', device: 'cuda:0', fallback: undefined, gpuUuid: 'GPU-1234', vramBytes: 8589934592 },
    ocr: { model: 'surya', version: 'v2', device: 'cpu', fallback: 'gpu_low_memory', pciBus: '0000:01:00.0' },
    incompletePages: [2],
    hardware: { adapters: [{ name: 'RTX 4090' }] },
    hostname: 'secret-host',
  })
  assert.deepEqual(projected, {
    generation: 'gen-1',
    digest: 'a'.repeat(64),
    layout: { model: 'heron', version: 'v1', device: 'cuda:0' },
    ocr: { model: 'surya', version: 'v2', device: 'cpu', fallback: 'gpu_low_memory' },
    incompletePages: [2],
  })
})

test('hardware metadata never enters SQLite source_revision.info or backups', async (t) => {
  const base = fixture(t)
  migrate(base.db)
  const smuggledLib = new Library(base.q, base.root, async (pdfPath, runDir, ocr, ocrModel) => {
    const parsed = await base.parse(pdfPath, runDir, ocr, ocrModel)
    return {
      ...parsed,
      layout: {
        model: 'heron',
        version: 'v1',
        device: 'cuda:0',
        gpuUuid: 'GPU-SECRET-UUID-1234',
        pciBus: '0000:01:00.0',
      },
      ocr: {
        model: 'datalab-to/surya-ocr-2',
        version: 'v2',
        device: 'cpu',
        fallback: 'gpu_low_memory',
        serialNumber: 'SN-999999',
      },
      hardware: { adapters: [{ name: 'NVIDIA RTX 4090', luid: 'deadbeef' }] },
      hostname: 'private-researcher-host',
    }
  })

  const project = smuggledLib.create('Privacy check')
  const source = await smuggledLib.importPDF(project.id, base.file, true, 'surya')

  const rawRow = base.db.prepare('SELECT info FROM source_revision WHERE id=?').get(source.id) as { info: string }
  for (const forbidden of [
    'GPU-SECRET-UUID',
    '0000:01:00.0',
    'SN-999999',
    'RTX 4090',
    'deadbeef',
    'private-researcher-host',
    '"hardware"',
  ]) {
    assert.ok(!rawRow.info.includes(forbidden), `SQLite source_revision.info leaked ${forbidden}`)
  }

  const backupDir = join(base.root, '..', 'privacy-backup')
  backup(base.db, base.root, backupDir)
  const backupDb = new DatabaseSync(join(backupDir, 'archive.sqlite'))
  try {
    const backedRow = backupDb.prepare('SELECT info FROM source_revision WHERE id=?').get(source.id) as { info: string }
    const parsedInfo = JSON.parse(backedRow.info)
    assert.deepEqual(Object.keys(parsedInfo).sort(), ['digest', 'generation', 'incompletePages', 'layout', 'ocr'])
    assert.deepEqual(parsedInfo.layout, { model: 'heron', version: 'v1', device: 'cuda:0' })
    assert.deepEqual(parsedInfo.ocr, {
      model: 'datalab-to/surya-ocr-2',
      version: 'v2',
      device: 'cpu',
      fallback: 'gpu_low_memory',
    })
    const prefRows = backupDb.prepare('SELECT key, value FROM preference').all()
    assert.equal(
      prefRows.some(r => JSON.stringify(r).toLowerCase().includes('hardware')),
      false,
    )
    const resultText = readFileSync(join(backupDir, 'runs', source.id, 'result', 'result.json'), 'utf8')
    assert.equal(resultText.includes('GPU-SECRET-UUID'), false)
    assert.equal(resultText.includes('RTX 4090'), false)
  } finally {
    backupDb.close()
  }
})
