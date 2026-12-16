import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { hasLicenseGap } from '../build.mjs'
import { stageCodexPackage, validateCodexManifest } from '../codex-package.mjs'
import { notices } from '../notices.mjs'
import { restore } from '../src/archive.ts'
import { Connections } from '../src/connections.ts'
import { Engine } from '../src/engine.ts'
import { render } from '../src/export.ts'
import { Library } from '../src/library.ts'
import { models } from '../src/models.ts'
import { Queue } from '../src/queue.ts'
import { Reviews } from '../src/reviews.ts'
import {
  createCodexAuthController,
  listCodexModels,
  resolveCodexExecutable,
  type CodexAuthController,
} from '../src/transport.ts'
import { access } from '../src/vault.ts'
import { Workspace } from '../src/workspace.ts'

const desktopRoot = fileURLToPath(new URL('..', import.meta.url))
const runtimeDir = join(desktopRoot, 'runtime')
const hasStagedRuntime = existsSync(join(runtimeDir, '.free-runtime'))
const transportFixture = join(desktopRoot, 'test', 'transport-fixture.mjs')
const cleanPath =
  process.platform === 'win32'
    ? join(process.env.SystemRoot || 'C:\\Windows', 'System32')
    : '/usr/bin:/bin'

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

function buildCleanEnv(extra: Record<string, string | undefined> = {}): Record<string, string> {
  const env: Record<string, string> = { PATH: cleanPath }
  for (const key of ['SystemRoot', 'WINDIR', 'TMP', 'TEMP', 'TMPDIR', 'LANG', 'LC_ALL']) {
    const val = process.env[key]
    if (val !== undefined) env[key] = val
  }
  for (const [key, val] of Object.entries(extra)) {
    if (val !== undefined) env[key] = val
  }
  return env
}

function runProcess(
  command: string,
  args: string[],
  options: { cwd?: string; env: Record<string, string>; timeout?: number },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        cwd: options.cwd,
        env: options.env,
        windowsHide: true,
        timeout: options.timeout ?? 60_000,
        maxBuffer: 8 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`${command} failed: ${error.message}\nstdout=${stdout}\nstderr=${stderr}`))
          return
        }
        resolve({ stdout, stderr })
      },
    )
  })
}

function walkFiles(root: string): string[] {
  const out: string[] = []
  function visit(dir: string, prefix: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = join(dir, entry.name)
      if (entry.isDirectory()) visit(full, rel)
      else out.push(rel)
    }
  }
  visit(root, '')
  return out.sort()
}

function tarHeader(name: string, size: number, typeflag = '0', mode = 0o644) {
  const hdr = Buffer.alloc(512, 0)
  hdr.write(name, 0, Math.min(Buffer.byteLength(name), 100), 'utf8')
  hdr.write(mode.toString(8).padStart(7, '0') + '\0', 100, 8, 'ascii')
  hdr.write('0000000\0', 108, 8, 'ascii')
  hdr.write('0000000\0', 116, 8, 'ascii')
  hdr.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
  hdr.write('00000000000\0', 136, 12, 'ascii')
  hdr.fill(0x20, 148, 156)
  hdr[156] = typeflag.charCodeAt(0)
  hdr.write('ustar\0', 257, 6, 'ascii')
  hdr.write('00', 263, 2, 'ascii')
  let sum = 0
  for (let i = 0; i < 512; i++) sum += hdr[i]
  hdr.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
  return hdr
}

function buildTarGz(entries: Array<{ name: string; type?: string; mode?: number; data?: Buffer | string }>) {
  const chunks: Buffer[] = []
  for (const entry of entries) {
    const data =
      entry.data == null ? Buffer.alloc(0) : Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8')
    chunks.push(tarHeader(entry.name, data.length, entry.type ?? '0', entry.mode ?? 0o644))
    if (data.length > 0) {
      chunks.push(data)
      const rem = data.length % 512
      if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0))
    }
  }
  chunks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(chunks))
}

test('Clean PATH: bundled Node.js 24 runs with node:sqlite and adjacent MSVC CRT DLLs', async (t) => {
  if (!hasStagedRuntime) {
    t.skip(`Staged runtime not present at ${runtimeDir}`)
    return
  }

  const nodeExe = join(runtimeDir, process.platform === 'win32' ? join('node', 'node.exe') : join('node', 'bin', 'node'))
  assert.equal(existsSync(nodeExe), true, `Missing bundled Node at ${nodeExe}`)

  if (process.platform === 'win32') {
    const nodeDir = dirname(nodeExe)
    for (const dll of [
      'vcruntime140.dll',
      'vcruntime140_1.dll',
      'vcruntime140_threads.dll',
      'msvcp140.dll',
      'msvcp140_atomic_wait.dll',
      'concrt140.dll',
      'vccorlib140.dll',
    ]) {
      assert.equal(existsSync(join(nodeDir, dll)), true, `Missing CRT DLL next to node.exe: ${dll}`)
    }
  }

  const workDir = mkdtempSync(join(tmpdir(), 'free-clean-node-'))
  t.after(() => rmSync(workDir, { recursive: true, force: true, maxRetries: 3 }))

  const script =
    "import('node:sqlite').then(({ DatabaseSync }) => { const db = new DatabaseSync(':memory:'); const row = db.prepare('SELECT 1 AS ok').get(); db.close(); console.log(JSON.stringify({ version: process.version, sqlite: process.versions.sqlite, execPath: process.execPath, ok: row.ok })); })"
  const { stdout } = await runProcess(nodeExe, ['-e', script], {
    cwd: workDir,
    env: buildCleanEnv(),
  })
  const parsed = JSON.parse(stdout.trim()) as { version: string; sqlite: string; execPath: string; ok: number }
  assert.match(parsed.version, /^v24\./)
  assert.ok(typeof parsed.sqlite === 'string' && parsed.sqlite.length > 0)
  assert.equal(parsed.ok, 1)
  assert.equal(realpathSync.native(parsed.execPath), realpathSync.native(nodeExe))
})

test('Clean PATH: bundled Python 3.13 imports pdf, reader, docling, torch, and transformers offline without .venv', async (t) => {
  if (!hasStagedRuntime) {
    t.skip(`Staged runtime not present at ${runtimeDir}`)
    return
  }

  const pythonExe = join(
    runtimeDir,
    process.platform === 'win32' ? join('python', 'python.exe') : join('python', 'bin', 'python3'),
  )
  assert.equal(existsSync(pythonExe), true, `Missing bundled Python at ${pythonExe}`)

  const isDevPth = existsSync(
    join(
      runtimeDir,
      'python',
      process.platform === 'win32' ? 'Lib' : 'lib/python3.13',
      'site-packages',
      'desktop-dev.pth',
    ),
  )
  if (process.platform === 'win32' && !isDevPth) {
    const pyDir = dirname(pythonExe)
    for (const dll of [
      'vcruntime140.dll',
      'vcruntime140_1.dll',
      'vcruntime140_threads.dll',
      'msvcp140.dll',
      'msvcp140_atomic_wait.dll',
    ]) {
      assert.equal(existsSync(join(pyDir, dll)), true, `Missing CRT DLL next to python.exe: ${dll}`)
    }
  }

  const workDir = mkdtempSync(join(tmpdir(), 'free-clean-python-'))
  const isolatedCache = join(workDir, 'cache')
  mkdirSync(isolatedCache, { recursive: true })
  t.after(() => rmSync(workDir, { recursive: true, force: true, maxRetries: 3 }))

  const serviceSrc = join(runtimeDir, 'service', 'src')
  const servicePy = join(runtimeDir, 'service', 'python')
  assert.equal(existsSync(serviceSrc), true)
  assert.equal(existsSync(servicePy), true)

  const probeCode = [
    'import json, sys',
    'import torch, transformers, docling, kei_exp, pdf, reader',
    'print(json.dumps({',
    '  "version": list(sys.version_info[:2]),',
    '  "prefix": sys.prefix,',
    '  "surya": pdf.SURYA_OCR,',
    '  "suryaFiles": len(pdf.SURYA_FILES),',
    '  "hasReplay": hasattr(reader, "Replay"),',
    '  "torch": torch.__version__,',
    '  "transformers": transformers.__version__,',
    '  "doclingOrigin": getattr(docling, "__file__", ""),',
    '}))',
  ].join('\n')

  const { stdout } = await runProcess(pythonExe, ['-B', '-c', probeCode], {
    cwd: workDir,
    timeout: 120_000,
    env: buildCleanEnv({
      PYTHONPATH: [serviceSrc, servicePy].join(delimiter),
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
    }),
  })
  const parsed = JSON.parse(stdout.trim()) as {
    version: number[]
    prefix: string
    surya: string
    suryaFiles: number
    hasReplay: boolean
    torch: string
    transformers: string
    doclingOrigin: string
  }
  assert.deepEqual(parsed.version, [3, 13])
  assert.equal(realpathSync.native(parsed.prefix), realpathSync.native(join(runtimeDir, 'python')))
  assert.equal(parsed.surya, 'surya')
  assert.equal(parsed.suryaFiles, 9)
  assert.equal(parsed.hasReplay, true)
  assert.ok(parsed.torch.length > 0)
  assert.ok(parsed.transformers.length > 0)
  assert.equal(parsed.doclingOrigin.includes('.venv'), false)
})

test('Clean PATH: bundled Codex 0.178.0 resolves, verifies versions.json SHA-256, honors keyring store, and isolates CODEX_HOME', async (t) => {
  if (!hasStagedRuntime) {
    t.skip(`Staged runtime not present at ${runtimeDir}`)
    return
  }

  const codexPkgDir = join(runtimeDir, 'codex')
  const versions = JSON.parse(readFileSync(join(runtimeDir, 'versions.json'), 'utf8')) as {
    codex?: { version: string; target: string; entrypoint: string; files: Record<string, string> }
  }
  assert.ok(versions.codex, 'versions.json must include codex metadata')
  assert.equal(versions.codex.version, '0.178.0')
  const fileEntries = Object.entries(versions.codex.files)
  assert.ok(fileEntries.length >= 4)
  for (const [rel, expectedSha] of fileEntries) {
    const filePath = join(codexPkgDir, ...rel.split('/'))
    assert.equal(existsSync(filePath), true, `Missing staged Codex file: ${rel}`)
    assert.equal(sha256(readFileSync(filePath)), expectedSha, `SHA-256 mismatch for ${rel}`)
  }

  const resolved = resolveCodexExecutable(codexPkgDir, { required: true })
  assert.ok(resolved)
  assert.equal(resolved.direct, true)
  assert.ok(realpathSync.native(resolved.command[0]!).startsWith(realpathSync.native(codexPkgDir)))

  const workDir = mkdtempSync(join(tmpdir(), 'free-clean-codex-'))
  const archiveSibling = join(workDir, 'archive')
  const codexHome = join(workDir, 'codex-home')
  const fakeUserProfile = join(workDir, 'user-profile')
  const dotCodex = join(fakeUserProfile, '.codex')
  mkdirSync(archiveSibling, { recursive: true })
  mkdirSync(codexHome, { recursive: true })
  mkdirSync(dotCodex, { recursive: true })
  writeFileSync(join(dotCodex, 'sentinel.txt'), 'untouched')

  const prev = {
    PATH: process.env.PATH,
    FREE_CODEX_PACKAGE: process.env.FREE_CODEX_PACKAGE,
    FREE_CODEX_REQUIRED: process.env.FREE_CODEX_REQUIRED,
    FREE_CODEX_DEV_FALLBACK: process.env.FREE_CODEX_DEV_FALLBACK,
    CODEX_HOME: process.env.CODEX_HOME,
    USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME,
  }
  let authCtrl: CodexAuthController | undefined
  t.after(async () => {
    await authCtrl?.dispose()
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    rmSync(workDir, { recursive: true, force: true, maxRetries: 3 })
  })

  process.env.PATH = cleanPath
  process.env.FREE_CODEX_PACKAGE = codexPkgDir
  process.env.FREE_CODEX_REQUIRED = '1'
  delete process.env.FREE_CODEX_DEV_FALLBACK
  process.env.CODEX_HOME = codexHome
  process.env.USERPROFILE = fakeUserProfile
  process.env.HOME = fakeUserProfile

  const resolveFromEnv = () => resolveCodexExecutable(undefined, { required: true })
  authCtrl = createCodexAuthController(resolveFromEnv)
  assert.deepEqual(await authCtrl.status(), { state: 'unauthenticated' })
  assert.deepEqual(await listCodexModels(AbortSignal.timeout(15_000), resolveFromEnv()), {
    status: 'unauthenticated',
    models: [],
  })

  // Directly verify config/read honors cli_auth_credentials_store="keyring" under clean PATH + codex-path.
  const directRes = resolveFromEnv()!
  const codexChild = spawn(
    directRes.command[0]!,
    [...directRes.command.slice(1), '-c', 'cli_auth_credentials_store="keyring"'],
    {
      cwd: workDir,
      env: buildCleanEnv({
        PATH: [join(codexPkgDir, 'codex-path'), cleanPath].join(delimiter),
        CODEX_HOME: codexHome,
        USERPROFILE: fakeUserProfile,
        HOME: fakeUserProfile,
      }),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    },
  )
  const rl = createInterface({ input: codexChild.stdout, crlfDelay: Infinity })
  const closed = new Promise<void>((resolve) => codexChild.once('close', () => resolve()))
  try {
    const send = (method: string, id?: number, params?: unknown) =>
      codexChild.stdin.write(JSON.stringify({ method, id, params }) + '\n')
    send('initialize', 1, {
      clientInfo: { name: 'free-desktop', version: '1' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    })
    let storeValue: unknown
    let accountValue: unknown = 'unread'
    for await (const line of rl) {
      const msg = JSON.parse(line) as { id?: number; result?: Record<string, any> }
      if (msg.id === 1) {
        send('initialized')
        send('config/read', 2, { cwd: workDir, includeLayers: false })
      } else if (msg.id === 2) {
        storeValue = msg.result?.config?.cli_auth_credentials_store
        send('account/read', 3, { refreshToken: false })
      } else if (msg.id === 3) {
        accountValue = msg.result?.account
        break
      }
    }
    assert.equal(storeValue, 'keyring')
    assert.equal(accountValue, null)
  } finally {
    rl.close()
    codexChild.stdin.destroy()
    if (codexChild.exitCode === null && !codexChild.killed) codexChild.kill('SIGKILL')
    await closed
  }

  assert.deepEqual(readdirSync(dotCodex), ['sentinel.txt'])
  assert.equal(readFileSync(join(dotCodex, 'sentinel.txt'), 'utf8'), 'untouched')
  assert.deepEqual(readdirSync(archiveSibling), [])
  assert.ok(readdirSync(codexHome).length > 0)
})

test('CODEX_HOME and fake tokens are excluded from backup(), restore(), archive.sqlite, and report()', async (t) => {
  const appDataDir = mkdtempSync(join(tmpdir(), 'free-codex-isolation-'))
  const archiveDir = join(appDataDir, 'archive')
  const codexHomeDir = join(appDataDir, 'codex-home')
  const backupDir = join(appDataDir, 'backup-out')
  const restoredDir = join(appDataDir, 'restored-out')
  const sourcePdf = join(appDataDir, 'sample.pdf')
  mkdirSync(archiveDir)
  mkdirSync(codexHomeDir)

  const fakeCodexSecret = 'sk-fake-codex-home-secret-0001'
  const fakeSessionSecret = 'sk-fake-session-token-0002'
  writeFileSync(join(codexHomeDir, 'auth.json'), JSON.stringify({ tokens: { access_token: fakeCodexSecret } }))
  writeFileSync(join(codexHomeDir, 'config.toml'), 'cli_auth_credentials_store = "keyring"\n')
  writeFileSync(sourcePdf, '%PDF-1.6\nartificial bytes\n%%EOF')

  let vault: ReturnType<typeof access> | undefined
  let authCtrl: CodexAuthController | undefined
  t.after(async () => {
    await authCtrl?.dispose()
    vault?.close()
    rmSync(appDataDir, { recursive: true, force: true, maxRetries: 3 })
  })

  const parseStub = async (_input: string, run: string) => {
    const resultDir = join(run, 'result')
    const pagesDir = join(resultDir, 'pages')
    mkdirSync(pagesDir, { recursive: true })
    const generation = randomUUID()
    const pageBody = JSON.stringify({
      generation,
      page: 1,
      complete: true,
      markdown: 'page 1',
      segments: [],
      size_pt: [300, 500],
      units: [],
    })
    writeFileSync(join(pagesDir, '1.json'), pageBody)
    const pageHash = sha256(pageBody)
    const digest = sha256(JSON.stringify({ pages: { '1': pageHash } }))
    writeFileSync(
      join(resultDir, 'result.json'),
      JSON.stringify({
        result_version: 5,
        generation,
        digest,
        source_name: 'sample.pdf',
        status: 'success',
        incomplete: null,
        page_count: 1,
        pages: { '1': { sha256: pageHash, complete: true } },
        recipe: { source_sha256: sha256(readFileSync(sourcePdf)), transcriber: 'native' },
      }),
    )
    return {
      generation,
      digest,
      incompletePages: [],
      layout: { model: models.layout.repo, device: 'cpu' },
      ocr: null,
    }
  }

  authCtrl = createCodexAuthController(() => [process.execPath, transportFixture, 'login-pending'])
  vault = access(archiveDir, (db, profile) => {
    const q = new Queue(db)
    q.recover()
    const library = new Library(q, profile, parseStub)
    library.reconcile()
    const connections = new Connections(q, profile, async () => {
      throw Error('keyring_unavailable')
    })
    const engine = new Engine(q, library, async () => {
      throw Error('unused')
    })
    const app = new Workspace(
      q,
      library,
      connections,
      engine,
      new Reviews(q),
      async () => {},
      render,
      async () => ({ ready: true }),
      undefined,
      undefined,
      undefined,
      authCtrl,
    )
    return app.call.bind(app)
  })

  const codexConn = (await vault.call('addConnection', { provider: 'codex-cli', model: 'gpt-5.4' })) as { id: string }
  await vault.call('addConnection', {
    provider: 'openai',
    model: 'gpt-4o',
    apiKey: fakeSessionSecret,
    remember: false,
  })
  await vault.call('assign', { extract: codexConn.id })
  const started = (await vault.call('codexLoginStart', {})) as { authUrl: string }
  assert.match(started.authUrl, /^https:\/\/auth\.openai\.com\//)
  await vault.call('codexLoginCancel', {})

  const { id: projectId } = (await vault.call('createProject', { name: 'Isolation Project' })) as { id: string }
  await vault.call('importPDF', { projectId, path: sourcePdf, ocr: false })

  const rep = String(await vault.call('report', {}))
  for (const forbidden of [fakeCodexSecret, fakeSessionSecret, 'auth.openai.com', 'codex-home']) {
    assert.equal(rep.includes(forbidden), false, `report() leaked ${forbidden}`)
  }

  await vault.call('backup', { destination: backupDir })
  vault.close()
  vault = undefined
  restore(backupDir, restoredDir)

  for (const dir of [backupDir, restoredDir]) {
    const files = walkFiles(dir)
    assert.equal(files.includes('archive.sqlite'), true)
    assert.equal(files.some((f) => f.startsWith('pdfs/')), true)
    assert.equal(files.some((f) => f.startsWith('runs/')), true)
    assert.equal(files.some((f) => f.includes('codex-home') || f.endsWith('auth.json') || f.endsWith('config.toml')), false)

    for (const rel of files) {
      if (rel === 'archive.sqlite') continue
      const content = readFileSync(join(dir, rel), 'utf8')
      assert.equal(content.includes(fakeCodexSecret), false)
      assert.equal(content.includes(fakeSessionSecret), false)
      assert.equal(content.includes('auth.openai.com'), false)
    }

    const db = new DatabaseSync(join(dir, 'archive.sqlite'), { readOnly: true })
    try {
      const tables = db
        .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>
      for (const { name } of tables) {
        const rows = db.prepare(`SELECT * FROM "${name}"`).all()
        const serialized = JSON.stringify(rows)
        assert.equal(serialized.includes(fakeCodexSecret), false)
        assert.equal(serialized.includes(fakeSessionSecret), false)
        assert.equal(serialized.includes('auth.openai.com'), false)
        assert.equal(serialized.includes('codex-home'), false)
      }
      assert.equal(db.prepare('SELECT count(*) AS n FROM connection').get()?.n, 0)
      assert.equal(db.prepare('SELECT count(*) AS n FROM assignment').get()?.n, 0)
    } finally {
      db.close()
    }
  }
})

test('THIRD-PARTY.txt has zero GAP and license/manifest validation rejects GAP or tampered Codex package', (t) => {
  if (hasStagedRuntime) {
    const reportPath = join(runtimeDir, 'licenses', 'THIRD-PARTY.txt')
    assert.equal(existsSync(reportPath), true, `Missing ${reportPath}`)
    const report = readFileSync(reportPath, 'utf8')
    assert.equal(hasLicenseGap(report), false)
    assert.match(report, /Runtime \| codex-app-server \| 0\.178\.0 \| Apache-2\.0 \| licenses\/codex\/LICENSE, licenses\/codex\/NOTICE/)
    assert.match(report, /Runtime \| ripgrep \| 16\.0\.0 \| MIT OR Unlicense \| licenses\/ripgrep\/COPYING, licenses\/ripgrep\/LICENSE-MIT, licenses\/ripgrep\/UNLICENSE/)
    assert.match(report, /Runtime \| Node\.js \| v24\./)
    assert.match(report, /Runtime \| CPython \| 3\.13\./)

    for (const rel of [
      'licenses/node/LICENSE',
      'licenses/codex/LICENSE',
      'licenses/codex/NOTICE',
      'licenses/ripgrep/LICENSE-MIT',
      'licenses/ripgrep/UNLICENSE',
      'licenses/ripgrep/COPYING',
    ]) {
      assert.equal(existsSync(join(runtimeDir, rel)), true, `Missing staged license file: ${rel}`)
    }
  }

  // Verify build.mjs --bundle enforces zero-GAP hard failure.
  const buildSource = readFileSync(join(desktopRoot, 'build.mjs'), 'utf8')
  assert.match(buildSource, /if \(hasLicenseGap\(report\)\)\s*\{\s*throw Error\('Missing or invalid license data in runtime\/licenses\/THIRD-PARTY\.txt \(GAP detected\)\.'\)/)

  // Verify hasLicenseGap rejects injected GAP rows in the index block while ignoring prose inside [Text N].
  const cleanReport = [
    'FREE Desktop — third-party notices',
    'Paths refer to files in the runtime. GAP requires review before release.',
    '',
    'Runtime | Node.js | v24.22.1 | MIT | licenses/node/LICENSE',
    '',
    '[Text 1]',
    'License body mentioning GAP should not fail.',
    '',
  ].join('\n')
  assert.equal(hasLicenseGap(cleanReport), false)
  const injectedGap = cleanReport.replace(
    'Runtime | Node.js | v24.22.1 | MIT | licenses/node/LICENSE',
    'Runtime | Node.js | v24.22.1 | MIT | licenses/node/LICENSE\nRuntime | codex-app-server | 0.178.0 | Apache-2.0 | GAP missing codex license',
  )
  assert.equal(hasLicenseGap(injectedGap), true)

  // Verify notices() detects missing runtime/licenses/codex/LICENSE and produces a GAP caught by hasLicenseGap.
  const base = mkdtempSync(join(tmpdir(), 'free-license-check-'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }))
  const staged = join(base, 'runtime')
  const site = process.platform === 'win32' ? 'Lib' : 'lib/python3.13'
  const writeStaged = (rel: string, content: string) => {
    const p = join(staged, rel)
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, content)
  }
  writeStaged(
    'versions.json',
    JSON.stringify({
      node: process.version,
      python: '3.13.18',
      packages: { dummy: '1' },
      npm: { app: { version: '1', license: 'MIT' } },
      codex: { version: '0.178.0', target: 'x86_64-pc-windows-msvc', entrypoint: 'bin/codex-app-server.exe', files: {} },
    }),
  )
  writeStaged('licenses/app/LICENSE', 'MIT')
  writeStaged('licenses/node/LICENSE', 'Node MIT')
  writeStaged('licenses/codex/NOTICE', 'Ratatui MIT')
  writeStaged('licenses/ripgrep/LICENSE-MIT', 'MIT')
  writeStaged('licenses/ripgrep/UNLICENSE', 'Unlicense')
  writeStaged('licenses/ripgrep/COPYING', 'Dual')
  writeStaged('python/lib/python3.13/LICENSE.txt', 'PSF')
  writeStaged(`python/${site}/site-packages/dummy-1.dist-info/METADATA`, 'Name: dummy\nVersion: 1\nLicense-Expression: MIT\n')
  writeStaged(`python/${site}/site-packages/dummy-1.dist-info/LICENSE`, 'MIT')

  const missingCodexLicenseReport = notices(staged)
  assert.equal(hasLicenseGap(missingCodexLicenseReport), true)
  assert.match(missingCodexLicenseReport, /codex-app-server .*GAP missing codex license/)

  writeStaged('licenses/codex/LICENSE', 'Apache-2.0')
  assert.equal(hasLicenseGap(notices(staged)), false)

  // Verify tampered codex-package.json fails validation & staging checks.
  const cacheDir = join(base, 'codex-cache')
  const tamperedGz = buildTarGz([
    {
      name: 'codex-package.json',
      data: JSON.stringify({
        layoutVersion: 1,
        version: '0.178.0',
        target: 'x86_64-pc-windows-msvc',
        variant: 'unexpected-variant',
        entrypoint: 'bin/codex-app-server.exe',
        execServer: 'bin/codex-exec-server.exe',
        pathDir: 'codex-path',
        resourcesDir: 'codex-resources',
      }),
    },
    { name: 'bin/codex-app-server.exe', mode: 0o755, data: 'app' },
    { name: 'bin/codex-exec-server.exe', mode: 0o755, data: 'exec' },
    { name: 'codex-path/rg.exe', mode: 0o755, data: 'rg' },
    { name: 'codex-resources/codex-command-runner.exe', mode: 0o755, data: 'runner' },
  ])
  const archiveCacheDir = join(cacheDir, '0.178.0', 'x86_64-pc-windows-msvc')
  mkdirSync(archiveCacheDir, { recursive: true })
  writeFileSync(join(archiveCacheDir, 'codex-app-server-package-x86_64-pc-windows-msvc.tar.gz'), tamperedGz)
  assert.throws(
    () => stageCodexPackage(join(base, 'out-pinned'), 'x86_64-pc-windows-msvc', cacheDir, true),
    /SHA-256 mismatch/,
  )
  assert.throws(
    () =>
      stageCodexPackage(join(base, 'out-tampered'), 'x86_64-pc-windows-msvc', cacheDir, true, {
        expectedSha256: sha256(tamperedGz),
      }),
    /variant/,
  )

  const pkgCopy = join(base, 'pkg-copy')
  mkdirSync(join(pkgCopy, 'bin'), { recursive: true })
  mkdirSync(join(pkgCopy, 'codex-path'), { recursive: true })
  mkdirSync(join(pkgCopy, 'codex-resources'), { recursive: true })
  writeFileSync(join(pkgCopy, 'bin/codex-app-server.exe'), 'app', { mode: 0o755 })
  writeFileSync(join(pkgCopy, 'bin/codex-exec-server.exe'), 'exec', { mode: 0o755 })
  writeFileSync(join(pkgCopy, 'codex-path/rg.exe'), 'rg', { mode: 0o755 })
  writeFileSync(join(pkgCopy, 'codex-resources/helper.exe'), 'helper', { mode: 0o755 })
  writeFileSync(
    join(pkgCopy, 'codex-package.json'),
    JSON.stringify({
      layoutVersion: 1,
      version: '0.178.0',
      target: 'x86_64-pc-windows-msvc',
      variant: 'codex-app-server',
      entrypoint: '../escape.exe',
      execServer: 'bin/codex-exec-server.exe',
      pathDir: 'codex-path',
      resourcesDir: 'codex-resources',
    }),
  )
  assert.throws(() => validateCodexManifest(pkgCopy, 'x86_64-pc-windows-msvc'), /Unsafe archive path/)
})
