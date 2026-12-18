import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { legacyAdviceV2, legacyLibraryV1, legacyQueueV4, migrate } from '../src/archive.ts'
import { Connections } from '../src/connections.ts'
import { Engine } from '../src/engine.ts'
import { render } from '../src/export.ts'
import { Library } from '../src/library.ts'
import { models, type OcrModel } from '../src/models.ts'
import { Preparation, type ComponentInventory, type Status } from '../src/preparation.ts'
import { Queue, schema as queueTables } from '../src/queue.ts'
import { Reviews } from '../src/reviews.ts'
import { listCodexModels, type CodexCatalogResult } from '../src/transport.ts'
import { access } from '../src/vault.ts'
import { Workspace, type WorkspaceState } from '../src/workspace.ts'

;(globalThis as { React?: typeof React }).React = React
registerHooks({
  load(url, context, nextLoad) {
    if (/\.(css|png|svg)$|\?url$/.test(url)) return { shortCircuit: true, format: 'module', source: 'export default ""' }
    if (url.endsWith('/ui/Pdf.tsx')) return { shortCircuit: true, format: 'module', source: 'export default function Pdf() { return null }' }
    return nextLoad(url, context)
  },
})

const { Session } = await import('../ui/session.ts')
const { fetchCodexModels, resolveCodexSelection } = await import('../ui/Connections.tsx')
const {
  default: SetupWizard,
  fallbackInventory,
  isWizardDismissDisabled,
  pendingQueueItems,
  remainingQueueItems,
  wizardDownloadItems,
} = await import('../ui/SetupWizard.tsx')
const { syncOcrPreference } = await import('../ui/App.tsx')

const desktopRoot = fileURLToPath(new URL('..', import.meta.url))
const pythonExe = join(
  desktopRoot,
  'python',
  process.platform === 'win32' ? join('.venv', 'Scripts', 'python.exe') : join('.venv', 'bin', 'python'),
)
const scriptsDir = join(desktopRoot, 'python')
const parsingSource = join(desktopRoot, '..', 'parsing_service', 'src')
const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

function runPythonSnippet(code: string, args: string[] = []): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      pythonExe,
      ['-u', '-c', code, ...args],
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
          PYTHONPATH: `${scriptsDir}${process.platform === 'win32' ? ';' : ':'}${parsingSource}`,
          PYTHONNOUSERSITE: '1',
          PYTHONSAFEPATH: '1',
          PYTHONDONTWRITEBYTECODE: '1',
          PYTHONUTF8: '1',
          HF_HUB_OFFLINE: '1',
          TRANSFORMERS_OFFLINE: '1',
          FREE_DESKTOP: '1',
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
  })
}

test('Codex discovery: chunked stdout, 100 vs 101 pages, stderr noise, malformed efforts, duplicate IDs, abort race', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'free-chal-codex-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))

  const serverScript = join(dir, 'codex-edge.mjs')
  writeFileSync(
    serverScript,
    `
import { createInterface } from 'node:readline'
const mode = process.argv[2]
let page = 0
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line)
  if (method === 'initialize') {
    if (mode === 'stderr-noise') process.stderr.write('WARN noisy stderr\\nnot json\\n')
    if (mode === 'chunked') {
      const msg = JSON.stringify({ id, result: { userAgent: 'x' } }) + '\\n'
      process.stdout.write(msg.slice(0, 7))
      setTimeout(() => process.stdout.write(msg.slice(7)), 15)
      continue
    }
    process.stdout.write(JSON.stringify({ id, result: { userAgent: 'x' } }) + '\\n')
  } else if (method === 'config/read') {
    process.stdout.write(JSON.stringify({ id, result: { config: { model_provider: 'openai', cli_auth_credentials_store: 'keyring' } } }) + '\\n')
  } else if (method === 'account/read') {
    process.stdout.write(JSON.stringify({ id, result: { account: { type: 'chatgpt' } } }) + '\\n')
  } else if (method === 'model/list') {
    page++
    if (mode === '100-pages' || mode === '101-pages') {
      const limit = mode === '100-pages' ? 100 : 101
      process.stdout.write(JSON.stringify({
        id,
        result: {
          data: [{ id: 'm-' + page, displayName: 'Model ' + page, isDefault: page === 1 }],
          nextCursor: page < limit ? 'c-' + page : null,
        },
      }) + '\\n')
    } else if (mode === 'chunked') {
      const resp = JSON.stringify({
        id,
        result: {
          data: [
            { id: 'm-null-efforts', supportedReasoningEfforts: null },
            { id: 'm-bad-item', supportedReasoningEfforts: [null, 42, { reasoningEffort: 'low' }] },
            { id: 'm-no-low', supportedReasoningEfforts: [null, { reasoningEffort: 'high' }] },
            { id: 'm-str-efforts', supportedReasoningEfforts: 'low' },
            { id: 'm-dup', displayName: 'First' },
            { id: 'm-dup', displayName: 'Second' },
          ],
          nextCursor: null,
        },
      }) + '\\n'
      for (let i = 0; i < resp.length; i += 11) {
        setTimeout(() => process.stdout.write(resp.slice(i, i + 11)), i)
      }
    } else if (mode === 'stderr-noise') {
      process.stderr.write('DEBUG listing\\n')
      process.stdout.write(JSON.stringify({ id, result: { data: [{ id: 'm-ok' }], nextCursor: null } }) + '\\n')
    } else if (mode === 'stdout-noise') {
      process.stdout.write('WARNING plain text on stdout\\n')
    }
  }
}
`,
  )

  const chunked = await listCodexModels(undefined, [process.execPath, serverScript, 'chunked'])
  assert.equal(chunked.status, 'ready')
  assert.deepEqual(
    chunked.models.map((m) => m.id),
    ['m-null-efforts', 'm-bad-item', 'm-str-efforts', 'm-dup'],
  )
  assert.equal(chunked.models.find((m) => m.id === 'm-dup')?.label, 'First')

  const p100 = await listCodexModels(undefined, [process.execPath, serverScript, '100-pages'])
  assert.equal(p100.status, 'ready')
  assert.equal(p100.models.length, 100)

  const p101 = await listCodexModels(undefined, [process.execPath, serverScript, '101-pages'])
  assert.deepEqual(p101, { status: 'error', models: [] })

  const stderrRes = await listCodexModels(undefined, [process.execPath, serverScript, 'stderr-noise'])
  assert.equal(stderrRes.status, 'ready')

  const stdoutRes = await listCodexModels(undefined, [process.execPath, serverScript, 'stdout-noise'])
  assert.deepEqual(stdoutRes, { status: 'error', models: [] })

  const ac = new AbortController()
  setTimeout(() => ac.abort(), 30)
  await assert.rejects(listCodexModels(ac.signal, [process.execPath, serverScript, 'hang']), /cancelled/)
})

test('BUG: listCodexModels accepts leading punctuation model IDs that Connections.add rejects', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'free-chal-codex-id-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))

  const serverScript = join(dir, 'codex-dot.mjs')
  writeFileSync(
    serverScript,
    `
import { createInterface } from 'node:readline'
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line)
  if (method === 'initialize') process.stdout.write(JSON.stringify({ id, result: {} }) + '\\n')
  else if (method === 'config/read') process.stdout.write(JSON.stringify({ id, result: { config: { model_provider: 'openai', cli_auth_credentials_store: 'keyring' } } }) + '\\n')
  else if (method === 'account/read') process.stdout.write(JSON.stringify({ id, result: { account: { type: 'chatgpt' } } }) + '\\n')
  else if (method === 'model/list') {
    process.stdout.write(JSON.stringify({
      id,
      result: { data: [{ id: '.dot-model' }, { id: '-dash-model' }, { id: 'gpt-5.4' }], nextCursor: null },
    }) + '\\n')
  }
}
`,
  )

  const catalog = await listCodexModels(undefined, [process.execPath, serverScript])
  assert.equal(catalog.status, 'ready')
  // Every model offered by listCodexModels must be savable via Connections.add().
  const db = new DatabaseSync(':memory:')
  const q = new Queue(db)
  const conns = new Connections(q, dir, async () => {
    throw Error('unused')
  })
  for (const model of catalog.models) {
    const added = await conns.add({ provider: 'codex-cli', model: model.id })
    assert.equal(added.model, model.id)
  }
})

test('Preparation & Workspace: batch validation, read-only/junction removal, verify tampering, concurrent deleteWeights, v2->v3 rollback & corrupt preferences', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'free-chal-prep-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))

  const modelsRoot = join(dir, 'models')
  mkdirSync(modelsRoot)
  const prep = new Preparation(modelsRoot)

  for (const bad of [
    null,
    [],
    { items: [] },
    { items: [{ kind: 'layout', revision: models.layout.revision }], extra: 1 },
    { items: [{ kind: 'layout', revision: models.layout.revision }, { kind: 'layout', revision: models.layout.revision }] },
    { items: [{ kind: 'unknown', revision: 'a'.repeat(40) }] },
    { items: [{ kind: 'surya', revision: 'bad' }] },
  ]) {
    assert.throws(() => prep.startBatch(bad), /invalid_request/)
  }

  // Read-only file removal
  const suryaDir = join(modelsRoot, models.surya.revision, models.surya.repo.replace('/', '--'))
  mkdirSync(suryaDir, { recursive: true })
  const roFile = join(suryaDir, 'config.json')
  writeFileSync(roFile, 'readonly-test')
  chmodSync(roFile, 0o444)
  prep.remove('surya')
  assert.equal(existsSync(suryaDir), false)

  // Junction / symlink parent protection
  const realTarget = join(dir, 'real-target')
  mkdirSync(realTarget, { recursive: true })
  writeFileSync(join(realTarget, 'keep.txt'), 'keep')
  const junctionRoot = join(dir, 'junction-root')
  mkdirSync(junctionRoot)
  symlinkSync(realTarget, join(junctionRoot, models.layout.revision), 'junction')
  const prepJunc = new Preparation(junctionRoot)
  assert.throws(() => prepJunc.remove('layout'), /save_failed/)
  assert.equal(existsSync(join(realTarget, 'keep.txt')), true)
  assert.deepEqual(await prepJunc.verify('layout'), { kind: 'layout', valid: false })

  // Verify rejects truncated, extra, and hardlinked files
  const layoutDir = join(modelsRoot, models.layout.revision, models.layout.repo.replace('/', '--'))
  mkdirSync(layoutDir, { recursive: true })
  for (const f of models.layout.files) {
    const fp = join(layoutDir, f.name)
    writeFileSync(fp, '')
    truncateSync(fp, f.size)
  }
  assert.deepEqual(await prep.verify('layout'), { kind: 'layout', valid: false })
  writeFileSync(join(layoutDir, 'extra.bin'), 'x')
  assert.deepEqual(await prep.verify('layout'), { kind: 'layout', valid: false })
  rmSync(join(layoutDir, 'extra.bin'))

  const hlPath = join(dir, 'hardlink-config.json')
  linkSync(join(layoutDir, 'config.json'), hlPath)
  assert.equal(prep.inventory().find((i) => i.kind === 'layout')?.installed, false)
  assert.deepEqual(await prep.verify('layout'), { kind: 'layout', valid: false })
  rmSync(hlPath)

  // Concurrent deleteWeights blocked during reprocess, allowed after
  const prof = join(dir, 'prof')
  mkdirSync(prof)
  mkdirSync(suryaDir, { recursive: true })
  for (const f of models.surya.files) writeFileSync(join(suryaDir, f.name), Buffer.alloc(1))
  const enteredReprocess = Promise.withResolvers<void>()
  const releaseReprocess = Promise.withResolvers<void>()
  let parseCount = 0
  const parseStub = async (_pdf: string, run: string, ocr: boolean) => {
    parseCount++
    if (parseCount === 2) {
      enteredReprocess.resolve()
      await releaseReprocess.promise
    }
    const pagesDir = join(run, 'result', 'pages')
    mkdirSync(pagesDir, { recursive: true })
    const gen = randomUUID()
    const pageBody = JSON.stringify({ generation: gen, page: 1, complete: true, markdown: 'ok', segments: [], size_pt: [100, 100], units: [] })
    writeFileSync(join(pagesDir, '1.json'), pageBody)
    const ph = sha256(pageBody)
    const digest = sha256(JSON.stringify({ pages: { '1': ph } }))
    writeFileSync(
      join(run, 'result', 'result.json'),
      JSON.stringify({
        result_version: 5,
        generation: gen,
        digest,
        source_name: 'a.pdf',
        status: 'success',
        incomplete: null,
        page_count: 1,
        pages: { '1': { sha256: ph, complete: true } },
        recipe: { source_sha256: sha256(Buffer.from('%PDF-1.6\ntest\n%%EOF')), transcriber: ocr ? 'hybrid' : 'native' },
      }),
    )
    return { generation: gen, digest, incompletePages: [], ocr: ocr ? { model: 'surya', device: 'cpu' } : null }
  }

  const vault1 = access(prof, (db, p) => {
    const q = new Queue(db)
    const lib = new Library(q, p, parseStub)
    const conns = new Connections(q, p, async () => {
      throw Error('x')
    })
    const eng = new Engine(q, lib, async () => {
      throw Error('x')
    })
    const ws = new Workspace(q, lib, conns, eng, new Reviews(q), async () => {}, render, async () => ({ ready: true }), undefined, prep)
    return ws.call.bind(ws)
  })
  const proj = (await vault1.call('createProject', { name: 'P' })) as { id: string }
  const pdfPath = join(dir, 'a.pdf')
  writeFileSync(pdfPath, '%PDF-1.6\ntest\n%%EOF')
  const src = (await vault1.call('importPDF', { projectId: proj.id, path: pdfPath, ocr: false })) as { id: string }
  const reproc = vault1.call('reprocess', { id: src.id, ocr: true, ocrModel: 'surya' })
  await enteredReprocess.promise
  await assert.rejects(vault1.call('deleteWeights', { kind: 'surya' }), /download_busy/)
  releaseReprocess.resolve()
  await reproc
  await vault1.call('deleteWeights', { kind: 'surya' })
  vault1.close()

  // v2 -> v4 migration rollback & backup + corrupt preference fallback
  const v2Profile = join(dir, 'v2-profile')
  mkdirSync(v2Profile)
  mkdirSync(join(v2Profile, 'pdfs'))
  mkdirSync(join(v2Profile, 'runs'))
  mkdirSync(join(v2Profile, 'staging'))
  const v2DbPath = join(v2Profile, 'archive.sqlite')
  {
    const db = new DatabaseSync(v2DbPath)
    db.exec(legacyQueueV4 + legacyLibraryV1 + legacyAdviceV2)
    db.exec('PRAGMA user_version=2')
    db.prepare('INSERT INTO project VALUES(?,?)').run(randomUUID(), 'Legacy V2')
    db.exec('PRAGMA query_only=ON')
    assert.throws(() => migrate(db), /migration_failed/)
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 2)
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='preference'").get(), undefined)
    db.close()
  }

  const v2Vault = access(v2Profile, (db, p) => {
    const q = new Queue(db)
    const lib = new Library(q, p, async () => {
      throw Error('unused')
    })
    const conns = new Connections(q, p, async () => {
      throw Error('x')
    })
    const eng = new Engine(q, lib, async () => {
      throw Error('x')
    })
    const ws = new Workspace(q, lib, conns, eng, new Reviews(q), async () => {}, render, async () => ({ ready: true }))
    return ws.call.bind(ws)
  })
  const v2State = (await v2Vault.call('state', {})) as WorkspaceState
  assert.equal(v2State.projects[0].name, 'Legacy V2')
  const backups = readdirSync(dir).filter((n) => n.startsWith('FREE-'))
  assert.equal(backups.length, 1)
  v2Vault.close()

  const prefDb = new DatabaseSync(v2DbPath)
  assert.throws(() => prefDb.prepare("INSERT INTO preference VALUES('ocrModel', '{not-json')").run())
  prefDb.prepare("INSERT OR REPLACE INTO preference VALUES('setupWizard', '{\"completed\":\"yes\"}')").run()
  prefDb.prepare("INSERT OR REPLACE INTO preference VALUES('ocrModel', '\"nonexistent_engine\"')").run()
  prefDb.close()

  const corrVault = access(v2Profile, (db, p) => {
    const q = new Queue(db)
    const lib = new Library(q, p, async () => {
      throw Error('unused')
    })
    const conns = new Connections(q, p, async () => {
      throw Error('x')
    })
    const eng = new Engine(q, lib, async () => {
      throw Error('x')
    })
    const ws = new Workspace(q, lib, conns, eng, new Reviews(q), async () => {}, render, async () => ({ ready: true }))
    return ws.call.bind(ws)
  })
  const corrState = (await corrVault.call('state', {})) as WorkspaceState
  assert.deepEqual(corrState.preferences, {
    setupWizard: { completed: false, skipped: false },
    ocrModel: 'surya',
    ocrModelChosen: false,
    wizardNeeded: true,
  })
  corrVault.close()
})

test('Surya 2 Python parity & boundary checks: SURYA_FILES parity, 192 vs 144 DPI check_render_size, malformed HTML', async (t) => {
  if (!existsSync(pythonExe)) {
    t.skip(`Desktop Python venv not found at ${pythonExe}`)
    return
  }
  const res = await runPythonSnippet(
    `
import json, sys, tempfile
from pathlib import Path
from unittest.mock import patch
import pypdfium2 as pdfium
from kei_exp.transcription.types import ConversionError
import pdf

assert pdf.SURYA_REPO == sys.argv[1]
assert list(pdf.SURYA_FILES) == json.loads(sys.argv[2])

# 6000x6000 pt fits 144 DPI (144M px) but exceeds MAX_RENDER_PIXELS at 192 DPI (256M px)
with tempfile.TemporaryDirectory() as d:
    base = Path(d)
    p = base / "big.pdf"
    with pdfium.PdfDocument.new() as doc:
        doc.new_page(6000, 6000)
        doc.save(p)
    root = base / "models"
    local = {"root": str(root), "models": {}}
    cfg = pdf.LayoutObjectDetectionOptions.from_preset(pdf.DEFAULT_LAYOUT_MODEL)
    lrepo = cfg.model_spec.get_engine_config(cfg.engine_options.engine_type).repo_id
    from kei_exp.canonical import sha256_file
    for kind, repo, files, rev in (("layout", lrepo, pdf.weights._LAYOUT_FILES, "a"*40), ("ocr", pdf.REPO, pdf.OCR_FILES, "b"*40), ("surya", pdf.SURYA_REPO, pdf.SURYA_FILES, "c"*40)):
        f = root / rev / repo.replace("/", "--")
        f.mkdir(parents=True)
        checks = []
        for n in files:
            fp = f / n
            fp.write_bytes(b"x")
            checks.append({"name": n, "size": 1, "sha256": sha256_file(fp)})
        local["models"][kind] = {"repo": repo, "revision": rev, "files": checks}
    # The blank page follows the scanned path. Stop at crop planning, before
    # decoding the synthetic weights or rendering the large page.
    with patch.object(pdf, "_plan_scanned_crops", side_effect=AssertionError("reached_planner")) as planner:
        try:
            pdf.convert(p, base / "r1", ocr=True, local=local, ocr_model="surya")
            raise AssertionError("expected ConversionError at 192 DPI")
        except ConversionError:
            planner.assert_not_called()
        try:
            pdf.convert(p, base / "r2", ocr=True, local=local, ocr_model="granite_docling_v2_2b")
            raise AssertionError("expected reached_planner")
        except AssertionError as e:
            assert str(e) == "reached_planner"
        planner.assert_called_once()
        assert planner.call_args.args[2] == 144

nested = pdf._parse_surya_full_page_html(
    '<div data-label="Text" data-bbox="10 10 500 500"><p data-bbox="1 2 3 4" data-label="X">Ok</p></div>'
    '<div data-label="Text" data-bbox="bad bbox">skip</div>',
    (1000, 1000),
)
assert len(nested) == 1 and nested[0]["html"] == "<p>Ok</p>"
print("OK")
`,
    [models.surya.repo, JSON.stringify(models.surya.files.map((f) => f.name))],
  )
  assert.equal(res.code, 0, `stderr=${res.stderr} stdout=${res.stdout}`)
  assert.equal(res.stdout.trim(), 'OK')
})

test('BUG: Surya 2 parsers accept NaN/Inf bboxes which crash convert() instead of skipping malformed blocks', async (t) => {
  if (!existsSync(pythonExe)) {
    t.skip(`Desktop Python venv not found at ${pythonExe}`)
    return
  }
  const res = await runPythonSnippet(`
import tempfile
from pathlib import Path
from unittest.mock import patch
from PIL import Image, ImageDraw
import torch
from transformers import AutoModelForImageTextToText, AutoProcessor
import pdf
from kei_exp.canonical import sha256_file
from kei_exp.transcription.types import OcrRegion, PageRecord, Transcription

# Non-finite coordinates in data-bbox or layout JSON should be ignored/skipped, never crash convert().
assert pdf._parse_surya_full_page_html('<div data-label="Text" data-bbox="nan 0 100 100"><p>hi</p></div>', (1000, 1000)) == []
assert pdf._parse_surya_layout('[{"label": "Text", "bbox": "inf 0 100 100", "count": 10}]') == []
print("OK")
`)
  assert.equal(res.code, 0, `stderr=${res.stderr} stdout=${res.stdout}`)
  assert.equal(res.stdout.trim(), 'OK')
})

test('BUG: SetupWizard remainingQueueItems drops cancelled single-item download when queue is absent', () => {
  const inv: ComponentInventory[] = fallbackInventory(null)
  const singleCancelled: Status = {
    kind: 'surya',
    state: 'cancelled',
    bytes: 500,
    total: 1_374_033_395,
  }
  const remaining = remainingQueueItems(singleCancelled, inv, [])
  assert.deepEqual(remaining, [{ kind: 'surya', revision: models.surya.revision }])
})

test('UI helpers: already-installed wizard skips downloads, CUDA 100% state, Board ocrModel sync, and stale Codex fetch', async () => {
  const allInstalled = fallbackInventory(null).map((i) => ({ ...i, installed: true }))
  assert.deepEqual(wizardDownloadItems({ layout: true, surya: true, ocr: false, cuda: false }, allInstalled), [])

  const cuda100 = renderToStaticMarkup(
    React.createElement(
      Session.Provider,
      {
        value: {
          data: {
            projects: [],
            projectSources: [],
            projectId: undefined,
            jobs: [],
            active: true,
            connections: [],
            sessionMissing: [],
            preparation: {
              kind: 'cuda',
              state: 'downloading',
              bytes: 100,
              total: 100,
              overallBytes: 100,
              overallTotal: 100,
              queue: [{ kind: 'cuda', state: 'downloading', bytes: 100, total: 100 }],
            },
            cuda: { repo: 'free/cuda', revision: 'a'.repeat(40), size: 100, expanded: 200, installed: false },
            codexRuntime: null,
            modelInventory: fallbackInventory({ repo: 'free/cuda', revision: 'a'.repeat(40), size: 100, expanded: 200, installed: false }),
            preferences: { setupWizard: { completed: false, skipped: false }, ocrModel: 'surya', ocrModelChosen: false, wizardNeeded: true },
            roles: { chat: undefined, schema: undefined, extract: undefined },
            effectiveRoles: { chat: null, schema: null, extract: null },
            sources: [],
            schemas: [],
            extractionSchemas: [],
          },
          busy: '',
          error: '',
          notice: '',
          work: async () => true,
          connect: () => {},
        },
      },
      React.createElement(SetupWizard, { onClose: () => {}, initialStep: 'progress' }),
    ),
  )
  assert.match(cuda100, /Verifying and installing CUDA\. This can take several minutes\./)

  assert.deepEqual(syncOcrPreference('granite_docling_v2_2b', 'surya', 'surya'), {
    ocrModel: 'granite_docling_v2_2b',
    prefOcr: 'surya',
  })
  assert.deepEqual(syncOcrPreference('granite_docling_v2_2b', 'surya', 'granite_docling_v2_2b'), {
    ocrModel: 'granite_docling_v2_2b',
    prefOcr: 'granite_docling_v2_2b',
  })

  // Stale response simulation for fetchCodexModels
  const slow: CodexCatalogResult = { status: 'ready', models: [{ id: 'old', label: 'Old', isDefault: true }] }
  const fast: CodexCatalogResult = { status: 'ready', models: [{ id: 'new', label: 'New', isDefault: true }] }
  let callIdx = 0
  const invoke = async <T,>(): Promise<T> => {
    const idx = ++callIdx
    if (idx === 1) {
      await new Promise((r) => setTimeout(r, 30))
      return slow as T
    }
    return fast as T
  }
  const p1 = fetchCodexModels(invoke, '')
  const p2 = fetchCodexModels(invoke, '')
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1.model, 'old')
  assert.equal(r2.model, 'new')
  assert.equal(resolveCodexSelection('new', fast), 'new')

  assert.equal(isWizardDismissDisabled(true, false, ''), true)
  assert.equal(isWizardDismissDisabled(false, true, ''), true)
  assert.equal(isWizardDismissDisabled(false, false, 'Saving…'), true)
  assert.equal(isWizardDismissDisabled(false, false, ''), false)
  const pending = pendingQueueItems([{ kind: 'surya', revision: models.surya.revision }], fallbackInventory(null))
  assert.equal(pending.length, 1)
  assert.equal(pending[0]?.state, 'pending')
})

test('Workspace.drain during verifyWeights cancels cleanly without save_failed', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'free-chal-drain-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))

  const modelsRoot = join(dir, 'models')
  mkdirSync(modelsRoot)
  const spec = JSON.stringify({
    format: 'free-cuda-1',
    target: process.platform === 'win32' ? 'win-amd64-cpython-313' : 'linux-x86_64-cpython-313',
    tree: '1'.repeat(64),
    lock: '2'.repeat(64),
    sha256: '3'.repeat(64),
    size: 100,
    expanded: 200,
    revision: 'a'.repeat(40),
    repo: 'free/cuda-runtime',
    name: 'cuda.zip',
  })
  const cudaSite = join(modelsRoot, 'a'.repeat(40), 'free--cuda-runtime', '1'.repeat(64))
  mkdirSync(cudaSite, { recursive: true })

  const enteredVerify = Promise.withResolvers<void>()
  const prep = new Preparation(
    modelsRoot,
    undefined,
    spec,
    async () => {},
    (_folder, _spec, signal) =>
      new Promise<boolean>((_resolve, reject) => {
        enteredVerify.resolve()
        signal.addEventListener('abort', () => reject(Error('aborted')), { once: true })
      }),
  )

  const prof = join(dir, 'prof')
  mkdirSync(prof)
  const v = access(prof, (db, p) => {
    const q = new Queue(db)
    const lib = new Library(q, p, async () => {
      throw Error('unused')
    })
    const conns = new Connections(q, p, async () => {
      throw Error('unused')
    })
    const eng = new Engine(q, lib, async () => {
      throw Error('unused')
    })
    const ws = new Workspace(q, lib, conns, eng, new Reviews(q), async () => {}, render, async () => ({ ready: true }), undefined, prep)
    return ws.call.bind(ws)
  })

  const verifyPromise = v.call('verifyWeights', { kind: 'cuda' })
  await enteredVerify.promise
  assert.equal(await v.call('drain', {}), null)
  assert.deepEqual(await verifyPromise, { kind: 'cuda', valid: false })
  v.close()
})
