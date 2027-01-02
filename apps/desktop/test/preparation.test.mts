import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { setImmediate as tick } from 'node:timers/promises'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { OCR_MODELS, OCR_MODEL_LABELS, models, ocrModelKind } from '../src/models.ts'
import { download } from '../src/download.ts'
import { modelFolder, Preparation } from '../src/preparation.ts'
import { pythonEnvironment, readerEnvironment } from '../src/python-env.ts'
import { rapidocr, rapidocrUrl } from '../src/rapidocr.ts'
import wheel from '../../parsing_service/src/kei_exp/kie/vision/desktop_rapidocr.json' with { type: 'json' }
const root = resolve('private-models')
const layout = { kind: 'layout', revision: models.layout.revision }
const ocr = { kind: 'ocr', revision: models.ocr.revision }
const surya = { kind: 'surya', revision: models.surya.revision }
const bytes = (kind) => models[kind].files.reduce((s, f) => s + f.size, 0)

for (const raw of [
  null,
  [],
  0,
  'ocr',
  {},
  { kind: 'foo' },
  { kind: '__proto__', revision: 'x' },
  { kind: 'layout' },
  { ...layout, revision: ocr.revision },
  { ...ocr, revision: ocr.revision.toUpperCase() },
  { ...ocr, repo: models.ocr.repo },
  { ...ocr, kind: ['ocr'] },
  { ...layout, url: 'https://invalid.invalid' },
  { ...layout, root: 'somewhere' },
  JSON.parse('{"__proto__":{},"kind":"layout","revision":"' + layout.revision + '"}'),
]) {
  test('reject ' + JSON.stringify(raw), () => {
    let calls = 0
    const p = new Preparation(root, async () => {
      calls++
    })
    assert.throws(() => p.start(raw), /invalid_request/)
    assert.equal(calls, 0)
    assert.equal(p.read(), null)
  })
}
test('no startup work, fixed manifest, snapshots contain only safe transfer counters', async () => {
  const log = []
  const p = new Preparation(root, async (directory, files, signal, progress) => {
    log.push({ directory, files, signal, progress })
  })
  assert.equal(p.read(), null)
  const local = p.local
  assert.equal(local.root, root)
  for (const k of ['layout', 'ocr', 'surya']) assert.deepEqual(local.models[k], models[k])
  p.cancel()
  await p.finish()
  assert.equal(log.length, 0)
  for (const request of [layout, ocr, surya]) {
    const { kind } = request
    const payload = { ...request }
    p.start(payload)
    payload.kind = 'bad'
    await p.finish()
    const { repo, revision, files } = models[kind]
    const item = log.at(-1)
    assert.equal(item.directory, root)
    assert.deepEqual(
      item.files,
      files.map((file) => ({ ...file, repo, revision })),
    )
    assert.equal(item.signal.aborted, false)
    const result = p.read()
    assert.deepEqual(result, { kind, state: 'ready', bytes: bytes(kind), total: bytes(kind) })
    result.bytes = 0
    assert.equal(p.read().bytes, bytes(kind))
  }
  assert.equal(log.length, 3)
})
test('concurrent starts, ordered progress, stale callbacks, release after cancellation', async () => {
  const active = []
  const p = new Preparation(root, (_dir, _files, signal, progress) => {
    const { promise, resolve, reject } = Promise.withResolvers()
    active.push({ promise, resolve, reject, signal, progress })
    return promise
  })
  p.start(ocr)
  assert.deepEqual(p.read(), { kind: 'ocr', state: 'downloading', bytes: 0, total: bytes('ocr') })
  assert.throws(() => p.start(layout), /download_busy/)
  assert.equal(active.length, 1)
  const a = active[0]
  a.progress(100)
  const snapshot = p.read()
  a.progress(125)
  assert.equal(snapshot.bytes, 100)
  for (const n of [12, 0, -1, 125.6, NaN, Infinity, bytes('ocr') + 1]) a.progress(n)
  assert.equal(p.read().bytes, 125)
  let settled = false
  const draining = p.finish().then(() => {
    settled = true
  })
  p.cancel()
  p.cancel()
  assert(a.signal.aborted)
  a.progress(126)
  assert.equal(p.read().bytes, 125)
  assert.throws(() => p.start(layout), /download_busy/)
  await tick()
  assert.equal(settled, false)
  a.resolve()
  await draining
  assert.equal(p.read().state, 'cancelled')
  p.start(layout)
  const b = active[1]
  a.progress(128)
  assert.equal(b.signal.aborted, false)
  assert.equal(p.read().bytes, 0)
  b.progress(33)
  b.resolve()
  await p.finish()
  b.progress(40)
  assert.deepEqual(p.read(), { kind: 'layout', state: 'ready', bytes: bytes('layout'), total: bytes('layout') })
})
for (const sync of [false, true])
  test('errors remain private and manual retry works, sync=' + sync, async () => {
    let calls = 0
    const p = new Preparation(root, () => {
      if (calls++) return Promise.resolve()
      const err = Error('private error')
      if (sync) throw err
      return Promise.reject(err)
    })
    p.start(layout)
    await p.finish()
    assert.deepEqual(p.read(), { kind: 'layout', state: 'failed', bytes: 0, total: bytes('layout') })
    assert.equal(calls, 1)
    p.start(ocr)
    await p.finish()
    assert.equal(p.read().state, 'ready')
    assert.equal(calls, 2)
  })
test('cancel aborts a pending write, waits for rejection and never marks it ready', async () => {
  const p = new Preparation(root, async (_dir, _files, signal) => {
    await tick()
    signal.throwIfAborted()
  })
  p.start(ocr)
  p.cancel()
  await p.finish()
  assert.equal(p.read().state, 'cancelled')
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
const gpu = { kind: 'cuda', revision: spec.revision }

test('GPU offer requires a trusted local descriptor and an installer', () => {
  const unexpected = () => assert.fail('unexpected transfer')
  assert.equal(new Preparation(root, unexpected, JSON.stringify(spec)).cuda, null)
  for (const item of [
    undefined,
    { target: 'wrong' },
    { revision: 'main' },
    { repo: 'org/../folder' },
    { name: 'CON.zip' },
    { name: '../runtime.zip' },
    { sha256: 'invalid' },
    { size: 0 },
    { expanded: Number.MAX_SAFE_INTEGER },
    { source: 'override' },
  ]) {
    const descriptor = item ? JSON.stringify({ ...spec, ...item }) : undefined
    const p = new Preparation(root, unexpected, descriptor, unexpected)
    assert.equal(p.cuda, null)
    assert.equal(p.runtime, null)
    assert.throws(() => p.start(gpu), /invalid_request/)
  }
})

test(
  'GPU installation is explicit, drains cancellation and resumes only in its own directory',
  { skip: process.arch !== 'x64' || !['win32', 'linux'].includes(process.platform) },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'free-models-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const folder = join(dir, spec.revision, 'example--component'),
      site = join(folder, spec.tree)
    const descriptor = JSON.stringify(spec)
    const transfers = []
    let installs = 0
    const p = new Preparation(
      dir,
      async (root, files) => {
        transfers.push({ root, files })
        mkdirSync(folder, { recursive: true })
      },
      descriptor,
      async (path, raw, signal) => {
        assert.equal(path, folder)
        assert.equal(raw, descriptor)
        installs++
        if (installs === 1) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
        else mkdirSync(site)
      },
    )
    assert.equal(p.runtime, null)
    assert.deepEqual(p.cuda, { repo: spec.repo, revision: spec.revision, size: 10, expanded: 20, installed: false })
    assert.equal(existsSync(folder), false)
    for (const invalid of [
      { ...gpu, revision: 'a'.repeat(40) },
      { ...gpu, repo: spec.repo },
      { ...gpu, name: spec.name },
    ])
      assert.throws(() => p.start(invalid), /invalid_request/)
    assert.equal(transfers.length, 0)
    p.start(gpu)
    await tick()
    assert.equal(installs, 1)
    assert.equal(p.runtime, null)
    assert.deepEqual(p.read(), { kind: 'cuda', state: 'downloading', bytes: 10, total: 10 })
    p.cancel()
    assert.throws(() => p.start(gpu), /download_busy/)
    await p.finish()
    assert.equal(p.read().state, 'cancelled')
    assert.equal(p.runtime, null)
    p.start(gpu)
    await p.finish()
    assert.equal(p.read().state, 'ready')
    const { name, repo, revision, size, sha256 } = spec
    assert.deepEqual(transfers, Array(2).fill({ root: dir, files: [{ name, repo, revision, size, sha256 }] }))
    assert.deepEqual(p.runtime, { folder, spec: descriptor })
    assert.equal(p.cuda.installed, true)
    const restart = new Preparation(dir, undefined, descriptor, () => assert.fail('automatic install'))
    assert.deepEqual(restart.runtime, p.runtime)
    rmdirSync(site)
    assert.equal(restart.runtime, null)
  },
)

test('models.surya manifest and OCR model helpers are valid', () => {
  assert.deepEqual(OCR_MODELS, ['surya', 'granite_docling_v2_2b'])
  assert.equal(OCR_MODEL_LABELS.surya, 'Surya 2')
  assert.equal(OCR_MODEL_LABELS.granite_docling_v2_2b, 'Granite Docling v2 2B')
  assert.equal(ocrModelKind('surya'), 'surya')
  assert.equal(ocrModelKind('granite_docling_v2_2b'), 'ocr')
  assert.equal(models.surya.repo, 'datalab-to/surya-ocr-2')
  assert.match(models.surya.revision, /^[a-f0-9]{40}$/)
  assert.equal(models.surya.files.length, 9)
  // Checked against the raw JSON at this revision. A single mistyped hex digit still passes the format check.
  assert.equal(models.surya.revision, 'a4f629809eec889a2c4fa23e197e85b6027e4d96')
  assert.equal(models.surya.files.find(file => file.name === 'generation_config.json')?.sha256,
    'fcd6cd2c517d0216bac9fad71663bd5cfadc6234afbd7f52cc481299814e8f79')
  assert.equal(models.surya.files.find(file => file.name === 'preprocessor_config.json')?.sha256,
    '957eb01d1ea45341a92d543daec95857a7cbeff5803834bc0603b27ba7b41b3f')
  for (const file of models.surya.files) {
    assert.ok(Number.isSafeInteger(file.size) && file.size > 0)
    assert.match(file.sha256, /^[a-f0-9]{64}$/)
  }
})

test('RapidOCR accepts only the confirmed PyPI wheel and stays separate from import OCR', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'free-positioning-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const transfers = []
  const p = new Preparation(dir, async (_, assets) => { transfers.push(assets) })
  const { name, size, sha256, url } = wheel
  assert.equal(name, 'rapidocr-3.10.1-py3-none-any.whl')
  assert.match(sha256, /^[0-9a-f]{64}$/)
  assert.equal(size, 27_292_350)
  assert.equal(new URL(url).origin, 'https://files.pythonhosted.org')
  assert.equal(new URL(url).pathname.split('/').at(-1), name)
  const kind = 'rapidocr'
  const repo = 'pypi/rapidocr'
  const revision = sha256.slice(0, 40)
  const request = { kind, revision }
  const asset = { repo, revision, name, size, sha256 }
  assert.deepEqual(p.inventory().filter(i => i.kind === kind), [
    { ...request, repo, size, installed: false, partialBytes: 0 },
  ])
  assert.equal(kind in p.local.models, false)
  assert.equal(rapidocrUrl(asset), url)
  for (const change of [{ repo: 'other/host' }, { revision: '0'.repeat(40) }, { name: '../other' },
                        { size: size + 1 }, { sha256: 'a'.repeat(64) }]) {
    assert.throws(() => rapidocrUrl({ ...asset, ...change }), /invalid_request/)
  }
  for (const change of [{ kind: 'obsolete' }, { revision: 'bad' }, { url }, { repo }, { name }]) {
    const invalid = { ...request, ...change }
    assert.throws(() => p.start(invalid), /invalid_request/)
    assert.throws(() => p.startBatch({ items: [request, invalid] }), /invalid_request/)
  }
  assert.deepEqual(transfers, [])
  assert.deepEqual(readdirSync(dir), [])
  p.startBatch({ items: [request] })
  await p.finish()
  assert.equal(p.read()?.state, 'ready')
  assert.deepEqual(transfers, [[asset]])
})

test('RapidOCR refuses redirects and never sends credentials or tries another source', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'free-pypi-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const requests = []
  const p = new Preparation(dir, (root, assets, signal, report) =>
    download(root, assets, signal, report, async (url, init) => {
      requests.push({ url, init })
      return new Response(null, { status: 302, headers: { location: 'https://example.invalid/elsewhere' } })
    }))
  p.start({ kind: 'rapidocr', revision: rapidocr.revision })
  await p.finish()
  assert.equal(p.read()?.state, 'failed')
  assert.equal(requests.length, 1)
  const [{ url, init }] = requests
  assert.equal(url, wheel.url)
  assert.equal(init.redirect, 'error')
  assert.equal(init.credentials, 'omit')
  assert.deepEqual([...new Headers(init.headers)], [['accept-encoding', 'identity']])
  assert.equal(existsSync(join(modelFolder(dir, 'rapidocr'), wheel.name)), false)
})

test('RapidOCR is enabled only for a freshly verified local wheel, even with hostile host settings', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'free-rapidocr-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // Keep the published filename and use locally hashed synthetic bytes, never a Python installation.
  const bytes = Buffer.from('offline model data')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const pinned = { ...rapidocr }
  t.after(() => { Object.assign(rapidocr, pinned) })
  Object.assign(rapidocr, {
    revision: sha256.slice(0, 40), files: [{ name: wheel.name, size: bytes.length, sha256 }],
  })
  const folder = modelFolder(dir, 'rapidocr')
  const path = join(folder, wheel.name)
  const legacy = join(dir, 'previous-component')
  mkdirSync(legacy)
  writeFileSync(join(legacy, wheel.name), bytes)
  for (const [key, value] of Object.entries({
    FREE_SCAN_MARKS: '1', FREE_RAPIDOCR_DIR: legacy, FREE_DESKTOP: '0',
    PYTHONPATH: legacy, HF_HUB_OFFLINE: '0', OPENAI_API_KEY: 'synthetic',
  })) {
    const before = process.env[key]
    t.after(() => {
      if (before === undefined) delete process.env[key]
      else process.env[key] = before
    })
    process.env[key] = value
  }
  const signal = new AbortController().signal
  let requests = 0
  const p = new Preparation(dir, (root, assets, signal, report) =>
    download(root, assets, signal, report, async () => {
      requests++
      return new Response(bytes)
    }))
  const source = join(dir, 'source')
  const off = pythonEnvironment(source)
  assert.equal(off.FREE_DESKTOP, '1')
  assert.equal(off.FREE_SCAN_MARKS, '0')
  assert.ok(!('FREE_RAPIDOCR_DIR' in off))
  assert.ok(!('OPENAI_API_KEY' in off))
  assert.equal(off.PYTHONPATH, source)
  assert.equal(off.HF_HUB_OFFLINE, '1')
  assert.equal(off.TRANSFORMERS_OFFLINE, '1')
  const environment = () => readerEnvironment(source, p, signal)
  assert.deepEqual(await environment(), off)
  assert.equal(requests, 0)
  assert.equal(folder, join(dir, rapidocr.revision, 'pypi--rapidocr'))
  const request = { kind: 'rapidocr', revision: rapidocr.revision }
  p.start(request)
  await p.finish()
  assert.equal(p.read()?.state, 'ready')
  assert.equal(requests, 1)
  assert.deepEqual(readdirSync(folder), [wheel.name])
  assert.deepEqual(readFileSync(path), bytes)
  const on = { ...off, FREE_SCAN_MARKS: '1', FREE_RAPIDOCR_DIR: folder }
  assert.deepEqual(await environment(), on)
  assert.deepEqual(await p.verify('rapidocr'), { kind: 'rapidocr', valid: true })
  assert.deepEqual(await readerEnvironment(source, new Preparation(dir), signal), on)
  await assert.rejects(readerEnvironment(source, p, AbortSignal.abort()), { name: 'AbortError' })

  // An unrelated transfer must not silently change a reader's word index on Resume.
  const gate = Promise.withResolvers<void>()
  const busy = new Preparation(dir, () => gate.promise)
  busy.start(layout)
  try {
    assert.deepEqual(await readerEnvironment(source, busy, signal), on)
  } finally {
    gate.resolve()
    await busy.finish()
  }

  const extra = join(folder, 'extra')
  writeFileSync(extra, 'unlisted')
  assert.deepEqual(await environment(), off)
  unlinkSync(extra)
  const linked = join(dir, 'alias')
  linkSync(path, linked)
  assert.deepEqual(await environment(), off)
  unlinkSync(linked)
  assert.deepEqual(await environment(), on)
  writeFileSync(path, Buffer.alloc(bytes.length))
  assert.deepEqual(await p.verify('rapidocr'), { kind: 'rapidocr', valid: false })
  assert.deepEqual(await environment(), off)
  assert.equal(requests, 1)
  writeFileSync(extra, 'unrelated')
  p.remove('rapidocr')
  assert.equal(existsSync(path), false)
  assert.equal(readFileSync(extra, 'utf8'), 'unrelated')
  assert.deepEqual(await environment(), off)
  assert.deepEqual(readFileSync(join(legacy, wheel.name)), bytes)
})

test('Preparation.inventory detects missing, partial, complete, extra, and symlinked files', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'free-inv-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const p = new Preparation(dir)
  const initial = p.inventory()
  assert.deepEqual(
    initial.map((i) => [i.kind, i.installed, i.partialBytes]),
    [
      ['layout', false, 0],
      ['table', false, 0],
      ['surya', false, 0],
      ['ocr', false, 0],
      ['embedding', false, 0],
      ['support', false, 0],
      ['rapidocr', false, 0],
    ],
  )
  const folder = join(dir, models.layout.revision, models.layout.repo.replace('/', '--'))
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'config.json.part'), Buffer.alloc(500))
  let inv = p.inventory().find((i) => i.kind === 'layout')
  assert.equal(inv.installed, false)
  assert.equal(inv.partialBytes, 500)

  for (const file of models.layout.files) {
    const fp = join(folder, file.name)
    writeFileSync(fp, '')
    truncateSync(fp, file.size)
  }
  inv = p.inventory().find((i) => i.kind === 'layout')
  assert.equal(inv.installed, true)
  assert.equal(inv.partialBytes, bytes('layout'))

  writeFileSync(join(folder, 'unexpected.txt'), 'x')
  inv = p.inventory().find((i) => i.kind === 'layout')
  assert.equal(inv.installed, false)
  unlinkSync(join(folder, 'unexpected.txt'))

  const outside = join(dir, 'outside')
  mkdirSync(outside)
  const hardTarget = join(outside, 'config.json')
  writeFileSync(hardTarget, Buffer.alloc(models.layout.files[0].size))
  unlinkSync(join(folder, 'config.json'))
  linkSync(hardTarget, join(folder, 'config.json'))
  inv = p.inventory().find((i) => i.kind === 'layout')
  assert.equal(inv.installed, false)

  try {
    unlinkSync(join(folder, 'config.json'))
    symlinkSync(hardTarget, join(folder, 'config.json'), 'file')
    inv = p.inventory().find((i) => i.kind === 'layout')
    assert.equal(inv.installed, false)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EPERM') throw err
  }

  const suryaFolder = join(dir, models.surya.revision, models.surya.repo.replace('/', '--'))
  mkdirSync(dirname(suryaFolder), { recursive: true })
  symlinkSync(outside, suryaFolder, 'junction')
  inv = p.inventory().find((i) => i.kind === 'surya')
  assert.equal(inv.installed, false)
  assert.equal(inv.partialBytes, 0)
})

test('TableFormer downloads and verifies a closed nested snapshot independently of the layout', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'free-tables-'))
  const pinned = models.table
  t.after(() => {
    Object.assign(models, { table: pinned })
    rmSync(dir, { recursive: true, force: true })
  })
  assert.equal(pinned.repo, 'docling-project/docling-models')
  assert.match(pinned.revision, /^[a-f0-9]{40}$/)
  assert.deepEqual(pinned.files.map(f => f.name), ['accurate', 'fast'].flatMap(mode =>
    ['tm_config.json', 'tableformer_' + mode + '.safetensors'].map(name => 'model_artifacts/tableformer/' + mode + '/' + name)))
  for (const file of pinned.files) {
    assert.match(file.sha256, /^[a-f0-9]{64}$/)
    assert.ok(file.size > 0)
  }

  // Keep the published repository, revision and filenames, using tiny, locally hashed fixtures.
  const files = pinned.files.map(({ name }) => ({
    name, size: name.length, sha256: createHash('sha256').update(name).digest('hex'),
  }))
  Object.assign(models, { table: { ...pinned, files } })
  const requests: string[] = []
  const prep = new Preparation(dir, (root, assets, signal, report) =>
    download(root, assets, signal, report, async url => {
      const prefix = 'https://huggingface.co/' + pinned.repo + '/resolve/' + pinned.revision + '/'
      assert.ok(String(url).startsWith(prefix))
      const name = String(url).slice(prefix.length)
      requests.push(name)
      return new Response(name)
    }))
  const table = () => prep.inventory().find(item => item.kind === 'table')!
  const layoutDir = modelFolder(dir, 'layout')
  mkdirSync(layoutDir, { recursive: true })
  assert.equal(table().installed, false)
  assert.throws(() => prep.start({ kind: 'table', revision: models.layout.revision }), /invalid_request/)
  assert.equal(requests.length, 0)
  prep.start({ kind: 'table', revision: pinned.revision })
  await prep.finish()
  assert.equal(prep.read()?.state, 'ready')
  assert.deepEqual(requests, files.map(file => file.name))
  assert.equal(table().installed, true)
  assert.equal((await prep.verify('table')).valid, true)
  const folder = modelFolder(dir, 'table')
  const config = join(folder, files[0].name)
  writeFileSync(config, Buffer.alloc(files[0].size))
  assert.equal((await prep.verify('table')).valid, false)
  writeFileSync(config, files[0].name)
  const extra = join(dirname(config), 'tableformer_extra.safetensors')
  writeFileSync(extra, 'unlisted')
  assert.equal((await prep.verify('table')).valid, false)
  assert.equal(table().installed, false)
  unlinkSync(extra)
  const nested = join(folder, 'model_artifacts', 'tableformer', 'fast')
  rmSync(nested, { recursive: true })
  symlinkSync(layoutDir, nested, 'junction')
  assert.equal((await prep.verify('table')).valid, false)
  assert.equal(table().installed, false)
  prep.remove('table')
  assert.equal(existsSync(folder), false)
  assert.equal(existsSync(layoutDir), true)
})

test('Preparation.verify detects missing/corrupt snapshots and CUDA verification', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'free-ver-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const descriptor = JSON.stringify(spec)
  let cudaValid = true
  const p = new Preparation(
    dir,
    async () => {},
    descriptor,
    async () => {},
    async () => cudaValid,
  )
  assert.throws(() => p.verify('unknown' as never), /invalid_request/)
  assert.deepEqual(await p.verify('layout'), { kind: 'layout', valid: false })
  const folder = join(dir, models.layout.revision, models.layout.repo.replace('/', '--'))
  mkdirSync(folder, { recursive: true })
  for (const file of models.layout.files) {
    const fp = join(folder, file.name)
    writeFileSync(fp, '')
    truncateSync(fp, file.size)
  }
  assert.deepEqual(await p.verify('layout'), { kind: 'layout', valid: false })

  if (process.arch === 'x64' && ['win32', 'linux'].includes(process.platform)) {
    assert.deepEqual(await p.verify('cuda'), { kind: 'cuda', valid: false })
    const site = join(dir, spec.revision, 'example--component', spec.tree)
    mkdirSync(site, { recursive: true })
    assert.deepEqual(await p.verify('cuda'), { kind: 'cuda', valid: true })
    cudaValid = false
    assert.deepEqual(await p.verify('cuda'), { kind: 'cuda', valid: false })

    // Fail-closed when no verifyCuda callback is wired.
    const noVerifier = new Preparation(dir, async () => {}, descriptor, async () => {})
    assert.deepEqual(await noVerifier.verify('cuda'), { kind: 'cuda', valid: false })
  } else {
    assert.equal(p.cuda, null)
    assert.throws(() => p.verify('cuda'), /invalid_request/)
  }
})

test('Preparation.startBatch validates, runs sequentially, handles cancel and failure', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'free-batch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const bad of [
    null,
    {},
    { items: [] },
    { items: [layout, layout] },
    { items: [layout], kind: 'layout' },
    { items: [{ kind: 'layout', revision: '0'.repeat(40) }] },
    JSON.parse('{"items":[{"kind":"layout","revision":"' + layout.revision + '"}],"__proto__":{}}'),
  ]) {
    const p = new Preparation(dir, async () => {})
    assert.throws(() => p.startBatch(bad), /invalid_request/)
  }

  const runs = []
  let failSecond = false
  let holdSecond = false
  let releaseSecond
  const p = new Preparation(dir, async (_root, files, signal, progress) => {
    runs.push(files[0].repo)
    const size = files.reduce((s, f) => s + f.size, 0)
    if (runs.length === 2 && holdSecond) {
      progress(100)
      await new Promise((resolve, reject) => {
        releaseSecond = resolve
        signal.addEventListener('abort', () => reject(Error('aborted')), { once: true })
      })
    }
    if (runs.length === 2 && failSecond) throw Error('boom')
    progress(size)
  })
  p.startBatch({ items: [layout, surya] })
  assert.throws(() => p.startBatch({ items: [layout] }), /download_busy/)
  await p.finish()
  assert.deepEqual(runs, [models.layout.repo, models.surya.repo])
  const total = bytes('layout') + bytes('surya')
  assert.deepEqual(p.read(), {
    kind: 'surya',
    state: 'ready',
    bytes: bytes('surya'),
    total: bytes('surya'),
    overallBytes: total,
    overallTotal: total,
    queue: [
      { kind: 'layout', state: 'ready', bytes: bytes('layout'), total: bytes('layout') },
      { kind: 'surya', state: 'ready', bytes: bytes('surya'), total: bytes('surya') },
    ],
  })

  runs.length = 0
  failSecond = true
  p.startBatch({ items: [layout, surya, ocr] })
  await p.finish()
  assert.equal(p.read().state, 'failed')
  assert.deepEqual(
    p.read().queue.map((q) => q.state),
    ['ready', 'failed', 'cancelled'],
  )

  runs.length = 0
  failSecond = false
  holdSecond = true
  p.startBatch({ items: [layout, surya, ocr] })
  await tick()
  p.cancel()
  await p.finish()
  releaseSecond?.()
  assert.equal(p.read().state, 'cancelled')
  assert.deepEqual(
    p.read().queue.map((q) => q.state),
    ['ready', 'cancelled', 'cancelled'],
  )
})

test('Preparation.remove deletes only target snapshot, no-ops when absent, rejects busy and symlinks', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'free-rm-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const p = new Preparation(
    dir,
    (_root, _files, signal) =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('aborted')), { once: true })),
  )
  assert.throws(() => p.remove('bad' as never), /invalid_request/)
  assert.throws(() => p.remove('cuda'), /invalid_request/)
  p.remove('surya')

  const suryaFolder = join(dir, models.surya.revision, models.surya.repo.replace('/', '--'))
  const layoutFolder = join(dir, models.layout.revision, models.layout.repo.replace('/', '--'))
  mkdirSync(suryaFolder, { recursive: true })
  mkdirSync(layoutFolder, { recursive: true })
  writeFileSync(join(suryaFolder, 'config.json.part'), 'partial')
  writeFileSync(join(layoutFolder, 'config.json'), 'keep')

  p.remove('surya')
  assert.equal(existsSync(suryaFolder), false)
  assert.equal(existsSync(dirname(suryaFolder)), false)
  assert.equal(existsSync(join(layoutFolder, 'config.json')), true)

  const outside = join(dir, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'secret'), 'safe')
  const revParent = join(dir, models.surya.revision)
  mkdirSync(revParent, { recursive: true })
  symlinkSync(outside, suryaFolder, 'junction')
  assert.throws(() => p.remove('surya'), /save_failed/)
  assert.equal(existsSync(join(outside, 'secret')), true)

  p.start(layout)
  assert.throws(() => p.remove('layout'), /download_busy/)
  p.cancel()
  await p.finish()
})
