import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate as tick } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { CURRENT_VERSION } from '../src/archive.ts'
import { Connections } from '../src/connections.ts'
import { download, type Asset } from '../src/download.ts'
import { Engine } from '../src/engine.ts'
import { render } from '../src/export.ts'
import { Library } from '../src/library.ts'
import { models, type OcrModel } from '../src/models.ts'
import { Preparation } from '../src/preparation.ts'
import { tesseract } from '../src/tesseract.ts'
import { Queue } from '../src/queue.ts'
import { Reviews } from '../src/reviews.ts'
import { createCodexAuthController, listCodexModels, type CodexAuthController } from '../src/transport.ts'
import { access } from '../src/vault.ts'
import { Workspace, type WorkspaceState } from '../src/workspace.ts'

const desktopRoot = fileURLToPath(new URL('..', import.meta.url))
const transportFixture = join(desktopRoot, 'test', 'transport-fixture.mjs')
const pythonExe = join(
  desktopRoot,
  'python',
  process.platform === 'win32' ? join('.venv', 'Scripts', 'python.exe') : join('.venv', 'bin', 'python'),
)
const scriptsDir = join(desktopRoot, 'python')
const pdfScript = join(scriptsDir, 'pdf.py')
const parsingSource = join(desktopRoot, '..', 'parsing_service', 'src')

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

function createParseStub(seen: Array<{ ocr: boolean; ocrModel?: OcrModel }>) {
  return async (input: string, run: string, ocr: boolean, ocrModel?: OcrModel) => {
    seen.push({ ocr, ocrModel })
    const pdfBytes = Buffer.from('%PDF-1.6\nartificial bytes\n%%EOF')
    const resultDir = join(run, 'result')
    const pagesDir = join(resultDir, 'pages')
    mkdirSync(pagesDir, { recursive: true })
    const generation = randomUUID()
    const pageBody = JSON.stringify({
      generation,
      page: 1,
      complete: true,
      markdown: `${ocr ? (ocrModel ?? 'default') : 'native'} page 1`,
      segments: [],
      size_pt: [300, 500],
      units: [],
    })
    writeFileSync(join(pagesDir, '1.json'), pageBody)
    const pageHash = sha256(pageBody)
    const digest = sha256(JSON.stringify({ pages: { '1': pageHash } }))
    const manifest = {
      result_version: 5,
      generation,
      digest,
      source_name: 'sample.pdf',
      status: 'success',
      incomplete: null,
      page_count: 1,
      pages: { '1': { sha256: pageHash, complete: true } },
      recipe: { source_sha256: sha256(pdfBytes), transcriber: ocr ? 'hybrid' : 'native' },
    }
    writeFileSync(join(resultDir, 'result.json'), JSON.stringify(manifest))
    // Keep input referenced so unused-param checks stay happy
    void input
    return {
      generation,
      digest,
      incompletePages: [],
      layout: { model: models.layout.repo, device: 'cpu' },
      ocr: ocr ? { model: ocrModel === 'surya' ? models.surya.repo : models.ocr.repo, device: 'cpu' } : null,
    }
  }
}

function openWorkspace(
  profileDir: string,
  options: {
    preparation?: Preparation
    codexExecutable?: string[]
    codexAuth?: CodexAuthController
    weights?: (ocr: boolean, ocrModel?: OcrModel) => Promise<{ ready: true }>
    parseLog?: Array<{ ocr: boolean; ocrModel?: OcrModel }>
  } = {},
) {
  let dbHandle!: DatabaseSync
  let app!: Workspace
  const parseLog = options.parseLog ?? []
  const vault = access(profileDir, (db, profile) => {
    dbHandle = db
    const q = new Queue(db)
    q.recover()
    const library = new Library(q, profile, createParseStub(parseLog))
    library.reconcile()
    const connections = new Connections(q, profile, async () => {
      throw Error('keyring_unavailable')
    })
    const engine = new Engine(q, library, async () => {
      throw Error('unused')
    })
    const reviews = new Reviews(q)
    app = new Workspace(
      q,
      library,
      connections,
      engine,
      reviews,
      async () => {},
      render,
      options.weights ?? (async () => ({ ready: true })),
      undefined,
      options.preparation,
      options.codexExecutable ? (signal) => listCodexModels(signal, options.codexExecutable) : undefined,
      options.codexAuth,
    )
    return app.call.bind(app)
  })
  return {
    vault,
    db: dbHandle,
    parseLog,
    call: <T = unknown,>(method: string, params: Record<string, unknown> = {}) => vault.call(method, params) as Promise<T>,
  }
}

test('R1: Codex discovery populates catalog via Workspace, saves chosen model, applies extract role, and persists', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'free-acc-r1-'))
  const profileDir = join(dir, 'profile')
  mkdirSync(profileDir)
  let boot: ReturnType<typeof openWorkspace> | undefined
  t.after(() => {
    boot?.vault.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })

  // 1. Authenticated paginated discovery -> addConnection -> assign -> state -> restart
  boot = openWorkspace(profileDir, {
    codexExecutable: [process.execPath, transportFixture, 'catalog-paginated'],
  })

  const catalog = await boot.call<{ status: string; models: Array<{ id: string; label: string; isDefault: boolean }> }>(
    'codexModels',
  )
  assert.equal(catalog.status, 'ready')
  assert.deepEqual(catalog.models, [
    { id: 'gpt-5.4', label: 'GPT-5.4', isDefault: true },
    { id: 'o4-mini', label: 'O4 Mini', isDefault: false },
    { id: 'codex-plain', label: 'codex-plain', isDefault: false },
  ])

  const chosen = catalog.models.find((m) => m.id === 'o4-mini')!
  const target = await boot.call<{ id: string; provider: string; model: string; baseUrl: string; credential: string }>(
    'addConnection',
    { provider: 'codex-cli', model: chosen.id },
  )
  assert.equal(target.provider, 'codex-cli')
  assert.equal(target.model, 'o4-mini')
  assert.equal(target.baseUrl, 'codex://local')
  assert.equal(target.credential, 'none')

  await boot.call('assign', { extract: target.id })
  const state1 = await boot.call<WorkspaceState>('state')
  assert.equal(state1.connections.length, 1)
  assert.equal(state1.roles.extract?.id, target.id)
  assert.equal(state1.roles.extract?.model, 'o4-mini')

  boot.vault.close()

  // Reopen same archive and confirm Codex model connection & extract assignment persist
  boot = openWorkspace(profileDir, {
    codexExecutable: [process.execPath, transportFixture, 'unauth'],
  })
  const state2 = await boot.call<WorkspaceState>('state')
  assert.equal(state2.roles.extract?.id, target.id)
  assert.equal(state2.roles.extract?.model, 'o4-mini')
  assert.equal(state2.connections[0]?.model, 'o4-mini')

  // 2. Unauthenticated Codex session reported cleanly
  const unauth = await boot.call<{ status: string; models: unknown[] }>('codexModels')
  assert.deepEqual(unauth, { status: 'unauthenticated', models: [] })
  boot.vault.close()

  // 3. Missing Codex binary (ENOENT) reported as not_installed
  boot = openWorkspace(profileDir, {
    codexExecutable: [join(dir, 'nonexistent-codex-cli')],
  })
  const missing = await boot.call<{ status: string; models: unknown[] }>('codexModels')
  assert.deepEqual(missing, { status: 'not_installed', models: [] })
})

test('R2: HTTP Range download/resume, wizard batch queue, cancel/resume, verify, delete, and SQLite archive persistence', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'free-acc-r2-'))
  let boot: ReturnType<typeof openWorkspace> | undefined
  let server: ReturnType<typeof createServer> | undefined
  t.after(() => {
    boot?.vault.close()
    server?.closeAllConnections()
    server?.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })

  // Part A: Real node:http server serving synthetic pinned assets with 200 + Range 206 resume & SHA-256 verification
  const payloadA = Buffer.alloc(65_536, 0x41)
  payloadA.write('surya-header')
  const payloadB = Buffer.from('{"architectures":["Surya"]}')
  const assets: Asset[] = [
    { repo: 'datalab-to/surya-ocr-2', revision: 'a'.repeat(40), name: 'weights.bin', size: payloadA.length, sha256: sha256(payloadA) },
    { repo: 'datalab-to/surya-ocr-2', revision: 'a'.repeat(40), name: 'config.json', size: payloadB.length, sha256: sha256(payloadB) },
  ]
  const byPath = new Map(
    assets.map((a, idx) => [`/${a.repo}/resolve/${a.revision}/${a.name}`, idx === 0 ? payloadA : payloadB]),
  )
  const seenRequests: Array<{ path: string; range: string | undefined }> = []
  let stallFirst = true

  server = createServer((req, res) => {
    const reqPath = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const range = req.headers.range
    seenRequests.push({ path: reqPath, range })
    const body = byPath.get(reqPath)
    if (!body) {
      res.writeHead(404)
      res.end()
      return
    }
    if (stallFirst && reqPath.endsWith('/weights.bin')) {
      stallFirst = false
      res.writeHead(200, { 'Content-Length': String(body.length) })
      res.write(body.subarray(0, 16_384))
      // Keep stream open until aborted by caller
      res.on('close', () => res.destroy())
      return
    }
    if (range) {
      const match = /^bytes=(\d+)-$/.exec(range)
      if (!match) {
        res.writeHead(416)
        res.end()
        return
      }
      const start = Number(match[1])
      if (start >= body.length) {
        res.writeHead(416)
        res.end()
        return
      }
      const slice = body.subarray(start)
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${body.length - 1}/${body.length}`,
        'Content-Length': String(slice.length),
      })
      res.end(slice)
      return
    }
    res.writeHead(200, { 'Content-Length': String(body.length) })
    res.end(body)
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))

  const port = (server!.address() as { port: number }).port
  const localHttpFetch: typeof fetch = (url, init) => {
    const u = new URL(String(url))
    assert.equal(u.hostname, 'huggingface.co')
    return fetch(`http://127.0.0.1:${port}${u.pathname}`, {
      ...init,
      redirect: 'manual',
    })
  }

  const httpModelsDir = join(dir, 'http-models')
  const abort1 = new AbortController()
  await assert.rejects(
    download(
      httpModelsDir,
      assets,
      abort1.signal,
      (bytes) => {
        if (bytes >= 16_384) abort1.abort()
      },
      localHttpFetch,
    ),
    /download_cancelled/,
  )
  // Resume from .part over HTTP 206
  const progressLog: number[] = []
  await download(httpModelsDir, assets, AbortSignal.timeout(5000), (n) => progressLog.push(n), localHttpFetch)
  assert.equal(progressLog.at(-1), payloadA.length + payloadB.length)
  assert.equal(seenRequests.some((r) => r.path.endsWith('/weights.bin') && r.range === 'bytes=16384-'), true)

  // Part B: Workspace + Preparation + Queue + archive.ts lifecycle across restarts
  const profileDir = join(dir, 'profile')
  const modelsDir = join(dir, 'models')
  mkdirSync(profileDir)
  mkdirSync(modelsDir)

  const layoutBytes = models.layout.files.reduce((sum, f) => sum + f.size, 0)
  const suryaBytes = models.surya.files.reduce((sum, f) => sum + f.size, 0)
  let pauseSurya = true
  let releasePausedSurya: (() => void) | undefined

  const populateFolder = (kind: 'layout' | 'surya') => {
    const pkg = models[kind]
    const folder = join(modelsDir, pkg.revision, pkg.repo.replace('/', '--'))
    mkdirSync(folder, { recursive: true })
    for (const file of pkg.files) {
      const fp = join(folder, file.name)
      writeFileSync(fp, '')
      truncateSync(fp, file.size)
    }
  }

  const transfer = async (_root: string, files: readonly Asset[], signal: AbortSignal, progress: (n: number) => void) => {
    const isSurya = files[0].repo === models.surya.repo
    const folder = join(modelsDir, files[0].revision, files[0].repo.replace('/', '--'))
    mkdirSync(folder, { recursive: true })
    if (isSurya && pauseSurya) {
      pauseSurya = false
      writeFileSync(join(folder, files[0].name + '.part'), Buffer.alloc(2048))
      progress(2048)
      await new Promise<void>((resolve, reject) => {
        releasePausedSurya = resolve
        signal.addEventListener('abort', () => reject(Error('download_cancelled')), { once: true })
      })
    }
    signal.throwIfAborted()
    populateFolder(isSurya ? 'surya' : 'layout')
    progress(files.reduce((sum, f) => sum + f.size, 0))
  }

  const prep1 = new Preparation(modelsDir, transfer)
  boot = openWorkspace(profileDir, { preparation: prep1 })

  assert.equal(boot.db.prepare('PRAGMA user_version').get()?.user_version, CURRENT_VERSION)

  let st = await boot.call<WorkspaceState>('state')
  assert.equal(st.preferences.wizardNeeded, true)
  assert.deepEqual(st.preferences.setupWizard, { completed: false, skipped: false })
  assert.equal(st.preferences.ocrModel, 'surya')
  assert.deepEqual(
    st.modelInventory.map((i) => [i.kind, i.installed, i.partialBytes]),
    [
      ['layout', false, 0],
      ['table', false, 0],
      ['surya', false, 0],
      ['ocr', false, 0],
      ['embedding', false, 0],
      ['support', false, 0],
      ...(tesseract ? [['tesseract', false, 0]] : []),
    ],
  )

  // Start batch download: layout + surya
  await boot.call('downloadWeights', {
    items: [
      { kind: 'layout', revision: models.layout.revision },
      { kind: 'surya', revision: models.surya.revision },
    ],
  })
  await tick()

  st = await boot.call<WorkspaceState>('state')
  assert.equal(st.preparation?.state, 'downloading')
  assert.equal(st.preparation?.kind, 'surya')
  assert.equal(st.preparation?.overallTotal, layoutBytes + suryaBytes)
  assert.equal(st.preparation?.overallBytes, layoutBytes + 2048)
  assert.deepEqual(
    st.preparation?.queue?.map((q) => [q.kind, q.state]),
    [
      ['layout', 'ready'],
      ['surya', 'downloading'],
    ],
  )

  // Cancel mid-batch, verify partial state & inventory, then resume remaining item
  await boot.call('cancelDownload')
  await prep1.finish()
  releasePausedSurya?.()

  st = await boot.call<WorkspaceState>('state')
  assert.equal(st.preparation?.state, 'cancelled')
  assert.deepEqual(
    st.preparation?.queue?.map((q) => [q.kind, q.state]),
    [
      ['layout', 'ready'],
      ['surya', 'cancelled'],
    ],
  )
  assert.equal(st.modelInventory.find((i) => i.kind === 'layout')?.installed, true)
  assert.equal(st.modelInventory.find((i) => i.kind === 'surya')?.installed, false)
  assert.equal(st.modelInventory.find((i) => i.kind === 'surya')?.partialBytes, 2048)

  // Resume surya
  await boot.call('downloadWeights', {
    items: [{ kind: 'surya', revision: models.surya.revision }],
  })
  await prep1.finish()

  st = await boot.call<WorkspaceState>('state')
  assert.equal(st.preparation?.state, 'ready')
  assert.equal(st.preparation?.overallBytes, suryaBytes)
  assert.equal(st.preparation?.overallTotal, suryaBytes)
  assert.equal(st.modelInventory.find((i) => i.kind === 'layout')?.installed, true)
  assert.equal(st.modelInventory.find((i) => i.kind === 'surya')?.installed, true)

  // Post-install verifyWeights & deleteWeights
  assert.deepEqual(await boot.call('verifyWeights', { kind: 'layout' }), { kind: 'layout', valid: false })
  await boot.call('deleteWeights', { kind: 'surya' })
  st = await boot.call<WorkspaceState>('state')
  assert.equal(st.modelInventory.find((i) => i.kind === 'surya')?.installed, false)
  assert.equal(st.modelInventory.find((i) => i.kind === 'layout')?.installed, true)

  // Complete wizard & persist ocrModel preference
  const prefs = await boot.call<WorkspaceState['preferences']>('setPreferences', {
    setupWizard: { completed: true },
    ocrModel: 'surya',
  })
  assert.deepEqual(prefs, {
    setupWizard: { completed: true, skipped: false },
    ocrModel: 'surya',
    ocrModelChosen: true,
    wizardNeeded: false,
  })

  // Passthrough of selected ocrModel on PDF import & reprocess
  const pdfFile = join(dir, 'sample.pdf')
  writeFileSync(pdfFile, '%PDF-1.6\nartificial bytes\n%%EOF')
  const { id: projectId } = await boot.call<{ id: string }>('createProject', { name: 'Wizard Project' })
  const imported = await boot.call<{ id: string }>('importPDF', { projectId, path: pdfFile, ocr: true })
  await boot.call('reprocess', { id: imported.id, ocr: true, ocrModel: 'granite_docling_v2_2b' })
  assert.deepEqual(boot.parseLog, [
    { ocr: true, ocrModel: 'surya' },
    { ocr: true, ocrModel: 'granite_docling_v2_2b' },
  ])

  boot.vault.close()

  // Reopen the SQLite archive and confirm the current version and persisted preferences
  const prep2 = new Preparation(modelsDir)
  boot = openWorkspace(profileDir, { preparation: prep2 })
  assert.equal(boot.db.prepare('PRAGMA user_version').get()?.user_version, CURRENT_VERSION)
  const reopened = await boot.call<WorkspaceState>('state')
  assert.deepEqual(reopened.preferences, {
    setupWizard: { completed: true, skipped: false },
    ocrModel: 'surya',
    ocrModelChosen: true,
    wizardNeeded: false,
  })
  assert.equal(reopened.modelInventory.find((i) => i.kind === 'layout')?.installed, true)
  assert.equal(reopened.modelInventory.find((i) => i.kind === 'surya')?.installed, false)
})

test('R3: Surya 2 Python sidecar subprocess verifies weights, detects absence/tampering, and rejects unknown ocrModel', async (t) => {
  if (!existsSync(pythonExe)) {
    t.skip(`Desktop Python venv not found at ${pythonExe}`)
    return
  }

  const dir = mkdtempSync(join(tmpdir(), 'free-acc-r3-'))
  const profileDir = join(dir, 'profile')
  const modelsRoot = join(dir, 'models')
  const isolatedCache = join(dir, 'empty-cache')
  mkdirSync(profileDir)
  mkdirSync(modelsRoot)
  mkdirSync(isolatedCache)
  let boot: ReturnType<typeof openWorkspace> | undefined
  t.after(() => {
    boot?.vault.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })

  const runPdfWeights = (payload: Record<string, unknown>) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      const child = execFile(
        pythonExe,
        ['-u', pdfScript],
        {
          cwd: scriptsDir,
          windowsHide: true,
          timeout: 60_000,
          env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            WINDIR: process.env.WINDIR,
            USERPROFILE: process.env.USERPROFILE,
            HOME: process.env.HOME,
            TMP: process.env.TMP,
            TEMP: process.env.TEMP,
            TMPDIR: process.env.TMPDIR,
            PYTHONPATH: parsingSource,
            PYTHONNOUSERSITE: '1',
            PYTHONSAFEPATH: '1',
            PYTHONDONTWRITEBYTECODE: '1',
            PYTHONUTF8: '1',
            HF_HUB_OFFLINE: '1',
            TRANSFORMERS_OFFLINE: '1',
            FREE_DESKTOP: '1',
            HF_HOME: isolatedCache,
            HF_HUB_CACHE: isolatedCache,
            HUGGINGFACE_HUB_CACHE: isolatedCache,
            DOCLING_ARTIFACTS_PATH: isolatedCache,
            DOCLING_CACHE_DIR: isolatedCache,
          },
        },
        (error, stdout, stderr) => {
          if (error && typeof error.code !== 'number') {
            reject(error)
            return
          }
          resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr })
        },
      )
      child.stdin!.end(JSON.stringify(payload) + '\n')
    })

  const writePackage = (kind: 'layout' | 'surya', revision: string) => {
    const pkg = models[kind]
    const folder = join(modelsRoot, revision, pkg.repo.replace('/', '--'))
    mkdirSync(folder, { recursive: true })
    const files = pkg.files.map((file) => {
      const content = Buffer.from(`synthetic-${kind}-${file.name}`)
      writeFileSync(join(folder, file.name), content)
      return { name: file.name, size: content.length, sha256: sha256(content) }
    })
    return { folder, entry: { repo: pkg.repo, revision, files } }
  }

  const layoutRev = 'a'.repeat(40)
  const suryaRev = 'b'.repeat(40)
  const layoutPkg = writePackage('layout', layoutRev)

  const localManifest: {
    root: string
    models: Record<string, { repo: string; revision: string; files: Array<{ name: string; size: number; sha256: string }> }>
  } = {
    root: modelsRoot,
    models: {
      layout: layoutPkg.entry,
    },
  }

  // Wire Workspace.weights directly to the real Python sidecar subprocess
  boot = openWorkspace(profileDir, {
    weights: async (ocr, ocrModel) => {
      const res = await runPdfWeights({ ocr, ocrModel, local: localManifest })
      const parsed = JSON.parse(res.stdout.trim())
      if (res.code === 0 && parsed.ready === true) return { ready: true }
      throw Error(parsed.error ?? 'conversion_failed')
    },
  })

  // 1. Surya 2 absent -> ocr_missing
  const absentRes = await runPdfWeights({ ocr: true, ocrModel: 'surya', local: localManifest })
  assert.equal(absentRes.code, 1)
  assert.deepEqual(JSON.parse(absentRes.stdout), { error: 'ocr_missing' })
  await assert.rejects(boot.call('weights', { ocr: true, ocrModel: 'surya' }), /ocr_missing/)

  // 2. Write all 9 Surya 2 files -> { ready: true }
  const suryaPkg = writePackage('surya', suryaRev)
  localManifest.models.surya = suryaPkg.entry

  const readyRes = await runPdfWeights({ ocr: true, ocrModel: 'surya', local: localManifest })
  assert.equal(readyRes.code, 0, `stderr=${readyRes.stderr} stdout=${readyRes.stdout}`)
  assert.deepEqual(JSON.parse(readyRes.stdout), { ready: true })
  assert.deepEqual(await boot.call('weights', { ocr: true, ocrModel: 'surya' }), { ready: true })
  // Default preference ocrModel is 'surya', so omitting ocrModel checks Surya 2 as well
  assert.deepEqual(await boot.call('weights', { ocr: true }), { ready: true })

  // 3. Tamper one of the 9 Surya 2 files (same byte length, wrong SHA-256) -> ocr_missing
  const targetFile = join(suryaPkg.folder, 'tokenizer.json')
  const tampered = Buffer.from('synthetic-surya-tokenizer.json'.replace('tokenizer', 'TAMPERED!'))
  assert.equal(tampered.length, suryaPkg.entry.files.find((f) => f.name === 'tokenizer.json')!.size)
  writeFileSync(targetFile, tampered)

  const tamperedRes = await runPdfWeights({ ocr: true, ocrModel: 'surya', local: localManifest })
  assert.equal(tamperedRes.code, 1)
  assert.deepEqual(JSON.parse(tamperedRes.stdout), { error: 'ocr_missing' })
  await assert.rejects(boot.call('weights', { ocr: true, ocrModel: 'surya' }), /ocr_missing/)

  // 4. Deleting a Surya 2 file -> ocr_missing
  unlinkSync(targetFile)
  const deletedRes = await runPdfWeights({ ocr: true, ocrModel: 'surya', local: localManifest })
  assert.equal(deletedRes.code, 1)
  assert.deepEqual(JSON.parse(deletedRes.stdout), { error: 'ocr_missing' })

  // 5. Unknown ocrModel -> conversion_failed without leaking tracebacks or filesystem paths
  const unknownRes = await runPdfWeights({ ocr: true, ocrModel: 'bogus_ocr_model', local: localManifest })
  assert.equal(unknownRes.code, 1)
  assert.deepEqual(JSON.parse(unknownRes.stdout), { error: 'conversion_failed' })
  assert.equal(unknownRes.stdout.includes('Traceback'), false)
  assert.equal(unknownRes.stdout.includes(modelsRoot), false)
  assert.equal(unknownRes.stderr.includes('Traceback'), false)
  assert.equal(unknownRes.stderr.includes(modelsRoot), false)
  await assert.rejects(boot.call('weights', { ocr: true, ocrModel: 'bogus_ocr_model' }), (err) => err instanceof z.ZodError)
})

test('R2 Part A: Guided Codex login/status/cancel/logout and drain cleanup through Workspace', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'free-acc-codex-auth-'))
  const profileDir = join(dir, 'profile')
  const stateFile = join(dir, 'auth-state.txt')
  const cancelMarker = join(dir, 'hung-cancel.txt')
  mkdirSync(profileDir)
  let boot: ReturnType<typeof openWorkspace> | undefined
  let authCtrl: CodexAuthController | undefined
  t.after(async () => {
    await authCtrl?.dispose()
    boot?.vault.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })

  const statefulExe = [process.execPath, transportFixture, 'auth-state:' + stateFile]
  authCtrl = createCodexAuthController(() => statefulExe)
  boot = openWorkspace(profileDir, {
    codexExecutable: statefulExe,
    codexAuth: authCtrl,
  })

  // 1. Starts unauthenticated for both status and model catalog
  assert.deepEqual(await boot.call('codexAuthStatus'), { state: 'unauthenticated' })
  assert.deepEqual(await boot.call('codexModels'), { status: 'unauthenticated', models: [] })

  // 2. Start login -> pending with allowlisted authUrl -> completes to authenticated without PII
  const started = await boot.call<{ loginId: string; authUrl: string }>('codexLoginStart')
  assert.equal(started.loginId, 'login-stateful')
  assert.match(started.authUrl, /^https:\/\/auth\.openai\.com\/oauth\/authorize\?/)
  assert.deepEqual(await boot.call('codexAuthStatus'), {
    state: 'pending',
    loginId: started.loginId,
    authUrl: started.authUrl,
  })

  for (let i = 0; i < 50; i++) {
    const st = await boot.call<{ state: string }>('codexAuthStatus')
    if (st.state === 'authenticated') break
    await new Promise((r) => setTimeout(r, 20))
  }
  const authed = await boot.call<{ state: string }>('codexAuthStatus')
  assert.deepEqual(authed, { state: 'authenticated' })
  assert.equal(JSON.stringify(authed).includes('fake@example.test'), false)

  // 3. After authentication, codexModels becomes ready
  const modelsAfterLogin = await boot.call<{ status: string; models: unknown[] }>('codexModels')
  assert.equal(modelsAfterLogin.status, 'ready')

  // 4. Logout clears session back to unauthenticated
  assert.deepEqual(await boot.call('codexLogout'), { state: 'unauthenticated' })
  assert.deepEqual(await boot.call('codexAuthStatus'), { state: 'unauthenticated' })
  assert.deepEqual(await boot.call('codexModels'), { status: 'unauthenticated', models: [] })

  boot.vault.close()
  await authCtrl.dispose()

  // 5. Pending login with hung cancel is killed cleanly by codexLoginCancel and drain
  const hungExe = [process.execPath, transportFixture, 'login-pending-hung-cancel:' + cancelMarker]
  authCtrl = createCodexAuthController(() => hungExe)
  boot = openWorkspace(profileDir, {
    codexExecutable: hungExe,
    codexAuth: authCtrl,
  })
  await boot.call('codexLoginStart')
  assert.deepEqual(await boot.call('codexLoginCancel'), { cancelled: true })
  assert.equal(existsSync(cancelMarker), true)
  assert.deepEqual(await boot.call('codexAuthStatus'), { state: 'unauthenticated' })

  await boot.call('codexLoginStart')
  assert.equal(await boot.call('prepareExit'), false)
  assert.equal((await boot.call('drain')) ?? null, null)
})
