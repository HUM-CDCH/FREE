import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { migrate } from '../src/archive.ts'
import { fieldMeaning } from '../src/durable-helpers.ts'
import { DurableStore } from '../src/durable.ts'
import { validator } from '../src/evidence.ts'
import { canonicalJson, Queue } from '../src/queue.ts'
import { Reviews } from '../src/reviews.ts'
import { start } from '../src/worker.ts'

const repoRoot = resolve(import.meta.dirname, '../../..')
const pythonExe =
  process.platform === 'win32'
    ? join(repoRoot, 'apps', 'parsing_service', '.venv', 'Scripts', 'python.exe')
    : join(repoRoot, 'apps', 'parsing_service', '.venv', 'bin', 'python')
const readerScript = resolve(import.meta.dirname, '..', 'python', 'reader.py')
const parsingServiceSrc = join(repoRoot, 'apps', 'parsing_service', 'src')

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

function buildRealRunDir(dir: string) {
  const gen = '20261218T060000.000000Z-e2efeed1'
  const sourceSha256 = sha256(Buffer.from('%PDF-1.6\nTitle: Atlante\n%%EOF'))
  const pagesDir = join(dir, 'result', 'pages')
  mkdirSync(pagesDir, { recursive: true })
  const pageObj = {
    generation: gen,
    page: 1,
    size_pt: [595.0, 842.0],
    units: [{ index: 0, kind: 'pdf_page', bbox_pt: [0.0, 0.0, 595.0, 842.0], crops: [] }],
    segments: [
      {
        text: 'Title: Atlante',
        html: null,
        markdown: null,
        label: 'text',
        confidence: null,
        status: 'ok',
        unit: 0,
        crop: null,
        bbox_px: [72.0, 64.0, 320.0, 82.0],
        bbox_pt: [72.0, 64.0, 320.0, 82.0],
        extent: 'block',
      },
    ],
    markdown: 'Title: Atlante',
    complete: true,
    warnings: [],
  }
  const pageJson = JSON.stringify(pageObj)
  writeFileSync(join(pagesDir, '1.json'), pageJson, 'utf8')
  const pageHash = sha256(pageJson)
  const digest = sha256(JSON.stringify({ pages: { '1': pageHash } }))
  const recipe = { source_sha256: sourceSha256, selection: 'all', ingest_digest: '0'.repeat(64) }
  const manifest = {
    result_version: 5,
    generation: gen,
    digest,
    fingerprint: sha256(canonicalJson(recipe)),
    recipe,
    source_name: 'article.pdf',
    page_count: 1,
    effective: {},
    status: 'success',
    pages: { '1': { sha256: pageHash, complete: true } },
    incomplete: null,
    started: '2026-12-18T06:00:00Z',
    seconds: 0.1,
    tokens: {},
  }
  writeFileSync(join(dir, 'result', 'result.json'), JSON.stringify(manifest), 'utf8')
  return { gen, sourceSha256, digest }
}

function spawnRealReader() {
  return spawn(pythonExe, ['-u', readerScript], {
    windowsHide: true,
    shell: false,
    env: {
      ...process.env,
      PYTHONPATH: parsingServiceSrc,
      PYTHONNOUSERSITE: '1',
      PYTHONSAFEPATH: '1',
      PYTHONDONTWRITEBYTECODE: '1',
      PYTHONUTF8: '1',
      HF_HUB_OFFLINE: '1',
      TRANSFORMERS_OFFLINE: '1',
      FREE_DESKTOP: '1',
    },
  })
}

function answerRealArticleRequest(req: { stage: string; schema?: Record<string, unknown> }, titleValue: string): string {
  const props = ((req.schema as { properties?: Record<string, Record<string, unknown>> } | undefined)?.properties ?? {})
  if (req.stage === 'grounding') {
    const out: Record<string, unknown> = {}
    for (const [key, spec] of Object.entries(props)) {
      if (spec.type === 'array') {
        out[key] = []
      } else if (Array.isArray(spec.enum)) {
        const choices = spec.enum as string[]
        out[key] = choices.find((c) => c !== 'NONE') ?? choices[0] ?? 'NONE'
      } else if (spec.type === 'object' && spec.properties && typeof spec.properties === 'object') {
        const sub = spec.properties as Record<string, Record<string, unknown>>
        const choices = Array.isArray(sub.label?.enum) ? (sub.label.enum as string[]) : ['NONE']
        const label = choices.find((c) => c !== 'NONE') ?? choices[0] ?? 'NONE'
        const item: Record<string, unknown> = { label, attribution: label !== 'NONE' }
        if ('quote' in sub) item.quote = titleValue
        out[key] = item
      }
    }
    return JSON.stringify(out)
  }
  if ('title' in props && !('fields' in props)) {
    const titleProp = props.title as { type?: string } | undefined
    if (titleProp?.type === 'object') {
      return JSON.stringify({ title: { value: titleValue, spans: [{ segment: 'p1_s0', quote: 'Atlante' }] } })
    }
    return JSON.stringify({ title: titleValue })
  }
  if ('values' in props) {
    return JSON.stringify({ values: { title: titleValue } })
  }
  if ('fields' in props) {
    return JSON.stringify({ fields: { title: titleValue } })
  }
  if ('quotes' in props) {
    return JSON.stringify({ quotes: [{ field: 'title', segment: 'p1_s0', quote: 'Atlante' }] })
  }
  if ('grounded' in props) {
    return JSON.stringify({ grounded: true })
  }
  return JSON.stringify({ title: titleValue })
}

test('E2E: real Node worker.ts <-> real Python reader.py round-trip with replayKeyVersion 2, guidance, promptDigest, and DurableStore.history', async (t) => {
  if (!existsSync(pythonExe)) {
    t.skip(`Parsing service Python venv not found at ${pythonExe}`)
    return
  }

  const runDir = mkdtempSync(join(tmpdir(), 'free-worker-reader-e2e-'))
  t.after(() => rmSync(runDir, { recursive: true, force: true }))
  const { gen, sourceSha256, digest } = buildRealRunDir(runDir)

  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  migrate(db)
  const q = new Queue(db)
  new Reviews(q)
  const store = new DurableStore(q)

  const titleNode = { id: 'f-title', name: 'title', type: 'string' as const }
  const projectId = randomUUID()
  const sourceRevisionId = randomUUID()
  const schemaRevisionId = randomUUID()
  const sel1 = randomUUID()
  const inputs1 = {
    projectId,
    sourceRevisionId,
    schemaRevisionId,
    selectionId: sel1,
    strategy: 'ARTICLE',
    generation: gen,
    sourceSha256,
    sourceDigest: digest,
    sourceName: 'article.pdf',
    incompletePages: [],
    model: 'test-model',
    target: {
      id: randomUUID(),
      provider: 'codex-cli',
      model: 'test-model',
      baseUrl: 'codex://local',
      contextTokens: 128000,
      maxTokens: 8192,
      credential: 'none',
    },
    schema: {
      recordScope: 'document',
      recordDescription: 'Article',
      schemaNodes: [titleNode],
    },
    options: {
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
      },
    },
    replayKeyVersion: 2,
  }
  const source = {
    id: sourceRevisionId,
    documentId: randomUUID(),
    projectId,
    sha256: sourceSha256,
    name: 'article.pdf',
    generation: gen,
    digest,
    info: { incompletePages: [] },
    runDir,
    pdf: '',
  }

  const job = q.admit('e2e-worker-reader-1', inputs1)
  const claimed1 = q.claim()!
  const prompts1: Array<{ stage: string; system: string; promptDigest?: string }> = []

  const run1 = start(
    q,
    claimed1,
    source,
    async () => async (req) => {
      prompts1.push({ stage: req.stage, system: req.system, promptDigest: (req as { promptDigest?: string }).promptDigest })
      return {
        text: answerRealArticleRequest(req, 'Atlante'),
        inputTokens: 120,
        outputTokens: 18,
      }
    },
    spawnRealReader(),
    validator(source, q),
    {
      loadGuidance: async () => [],
    },
  )
  await run1.finished

  assert.equal(q.get(job.id).state, 'complete', `run 1 failed with error=${q.get(job.id).error}`)
  assert.ok(prompts1.length >= 1, 'real reader.py must issue at least one model call')
  assert.match(prompts1[0]!.promptDigest ?? '', /^[a-f0-9]{64}$/, 'real reader.py must emit 64-hex promptDigest')
  const snap1 = q.latest(job.id)!
  const titleVal1 = snap1.snapshot.values.find((v) => v.fieldId === titleNode.id)!
  assert.equal(titleVal1.modelValue, 'Atlante')
  assert.equal(titleVal1.selectionId, sel1)
  assert.equal(snap1.snapshot.coverage.processingComplete, true)

  // Selection 2: adopt Selection 1's snapshot, explicitly reprocess title WITH active correction guidance!
  const sel2 = randomUUID()
  const head1 = q.get(job.id)
  const staged2 = q.stageSelection(job.id, head1.controlVersion, {
    ...inputs1,
    selectionId: sel2,
  })
  const adopted2 = q.adoptSelection(job.id, staged2.controlVersion, staged2.selectionId, [titleVal1.id])
  q.durableCommand(job.id, { id: randomUUID(), expectedVersion: adopted2.controlVersion, action: 'resume' })
  const claimed2 = q.claim()!
  const prompts2: Array<{ stage: string; system: string; promptDigest?: string }> = []
  const guidanceItem = {
    id: 'corr-e2e-1',
    included: true,
    candidate: {
      id: 'cand-e2e-1',
      fieldId: titleNode.id,
      meaning: fieldMeaning(titleNode),
      node: titleNode,
      modelDigest: '0'.repeat(64),
      value: 'Atlante Revised',
      sourceContext: JSON.stringify({ source: { scope: 'document', text: 'Title: Atlante' } }),
      grounded: false,
    },
  }

  const run2 = start(
    q,
    claimed2,
    source,
    async () => async (req) => {
      prompts2.push({ stage: req.stage, system: req.system, promptDigest: (req as { promptDigest?: string }).promptDigest })
      return {
        text: answerRealArticleRequest(req, 'Atlante'),
        inputTokens: 180,
        outputTokens: 20,
      }
    },
    spawnRealReader(),
    validator(source, q),
    {
      loadGuidance: async () => [guidanceItem],
    },
  )
  await run2.finished

  assert.equal(q.get(job.id).state, 'complete', `run 2 failed with error=${q.get(job.id).error}`)
  assert.ok(prompts2.length >= 1, 'explicitly reprocessed title must issue a fresh call in selection 2')
  assert.ok(
    prompts2.some((p) => p.system.includes('Atlante Revised')),
    'real reader.py must inject researcher correction guidance into the system prompt',
  )
  assert.notEqual(
    prompts1[0]!.promptDigest,
    prompts2[0]!.promptDigest,
    'guided selection 2 promptDigest must differ from unguided selection 1 promptDigest',
  )

  // Verify DurableStore.history() records BOTH real calls with distinct promptDigests, attempts, and consumed guidance!
  const hist = store.history(job.id)
  assert.ok(hist.captures.length >= 2, `expected >= 2 captures across selections, got ${hist.captures.length}`)
  const cap1 = hist.captures.find((c) => c.selectionId === sel1 && c.inputDigest === prompts1[0]!.promptDigest)
  const cap2 = hist.captures.find((c) => c.selectionId === sel2 && c.inputDigest === prompts2[0]!.promptDigest)
  assert.ok(cap1, 'selection 1 capture must record unguided promptDigest')
  assert.ok(cap2, 'selection 2 capture must record guided promptDigest')
  assert.equal(cap1.attemptId, claimed1.attempt)
  assert.equal(cap2.attemptId, claimed2.attempt)
  assert.notEqual(cap1.id, cap2.id)
  const req2 = cap2.request as { examples?: Array<{ id?: string; sourceContext?: unknown }> } | null
  assert.ok(req2?.examples?.some((ex) => ex.id === 'cand-e2e-1'), 'capture 2 must record consumed guidance example')
  assert.equal(JSON.stringify(req2).includes('Title: Atlante'), false, 'bulky sourceContext must be stripped from checkpoint request')
})
