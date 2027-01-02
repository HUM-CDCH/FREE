import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { migrate } from '../src/archive.ts'
import { containsAuthUrl, type ModelConfig } from '../src/connections.ts'
import { fieldMeaning } from '../src/durable-helpers.ts'
import { DurableStore } from '../src/durable.ts'
import { REFERENCE_ARTICLE } from 'extraction/extraction-method'
import type { SchemaNode } from 'extraction/schema'
import { buildValidatedOptions } from '../src/engine.ts'
import { validator } from '../src/evidence.ts'
import { tables as libraryTables } from '../src/library.ts'
import { pythonEnvironment } from '../src/python-env.ts'
import { canonicalJson, Queue } from '../src/queue.ts'
import { Reviews } from '../src/reviews.ts'
import { complete, tokenize } from '../src/transport.ts'
import { screenGuidance, start } from '../src/worker.ts'

const repoRoot = resolve(import.meta.dirname, '../../..')
const pythonExe =
  process.env.FREE_PYTHON?.trim() ||
  (process.platform === 'win32'
    ? join(repoRoot, 'apps', 'parsing_service', '.venv', 'Scripts', 'python.exe')
    : join(repoRoot, 'apps', 'parsing_service', '.venv', 'bin', 'python'))
const readerScript = resolve(import.meta.dirname, '..', 'python', 'reader.py')
const parsingServiceSrc = join(repoRoot, 'apps', 'parsing_service', 'src')

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

// Keep the extracted text fixture deliberately different from the visible PDF.
function nativePdf(pages: string[][]): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => (4 + 2 * i) + ' 0 R').join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  for (const lines of pages) {
    const stream = 'BT /F1 18 Tf 72 750 Td ' + lines.map(line => '(' + line + ') Tj').join(' 0 -28 Td ') + ' ET\n'
    objects.push(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> ' +
      `/Contents ${objects.length + 2} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
    )
  }
  let pdf = '%PDF-1.6\n'
  const offsets = objects.map((obj, index) => {
    const off = String(pdf.length).padStart(10, '0')
    pdf += `${index + 1} 0 obj\n${obj}\nendobj\n`
    return off + ' 00000 n \n'
  })
  return Buffer.from(pdf + `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}` +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`)
}

function buildRealRunDir(dir: string, pdfBytes?: Buffer, complete = true) {
  const gen = '20261218T060000.000000Z-e2efeed1'
  const sourceSha256 = sha256(pdfBytes ?? Buffer.from('%PDF-1.6\nTitle: Atlante\n%%EOF'))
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
    complete,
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
    status: complete ? 'success' : 'incomplete',
    pages: { '1': { sha256: pageHash, complete } },
    incomplete: complete ? null : 'synthetic layout failure',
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
    env: pythonEnvironment(parsingServiceSrc),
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

const titleNode = { id: 'f-title', name: 'title', type: 'string' } as const
function correction(id: string, value: string, node: SchemaNode = titleNode) {
  return { id, candidate: { id, fieldId: node.id, meaning: fieldMeaning(node), node, value,
    sourceContext: 'Synthetic previous excerpt', grounded: false } }
}

for (const [strategy, provider] of [
  ['ARTICLE', 'vllm'], ['CATALOG', 'vllm'], ['ARTICLE', 'openai-compatible'],
  ['ARTICLE', 'codex-cli'], ['CATALOG', 'claude-code'],
] as const) {
  test(`PDF reader ${strategy} on ${provider} verifies the page, commits only metadata and replays after pause`, async t => {
    if (!existsSync(pythonExe)) return t.skip('Parsing service venv unavailable')
    const { id, q, source, target } = pdfJob(t, [['Title Aurora', 'Title Borealis']], strategy, [titleNode],
      { provider, incompleteLayout: true })
    let calls = 0
    let imagePayload = ''
    const article = strategy === 'ARTICLE'
    const command = [process.execPath, join(import.meta.dirname, 'vision-cli-fixture.mjs'), provider, strategy.toLowerCase()]
    const records = article ? [{ title: 'Aurora' }] : [{ title: 'Aurora' }, { title: 'Borealis' }]
    const content = JSON.stringify({
      data: article ? records[0] : { records },
      refs: records.map((_, i) => [article ? 'title' : 'records[' + i + '].title', 1, i + 1, i + 1]),
      more: false, cursor: null, ...(article ? {} : { continues_prev: false }),
    })
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      assert.ok(provider === 'vllm' || provider === 'openai-compatible')
      const body = JSON.parse(String(init?.body))
      assert.match(body.messages[0].content, /Guidance sample/)
      const [text, image] = body.messages[1].content
      assert.match(text.text, /Aurora/)
      assert.doesNotMatch(text.text, /Atlante/)
      assert.equal(image.type, 'image_url')
      assert.ok(image.image_url.url.split(',')[1] === imagePayload)
      assert.equal(body.max_tokens, 1024)
      return Response.json({
        choices: [{ message: { content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 300, completion_tokens: 50 },
      })
    })
    const store = new DurableStore(q)
    const initial = correction('example', 'Guidance sample one')
    const run = () => start(q, q.claim()!, source, async () => async (req, signal) => {
      calls++
      assert.match(req.system, calls === 1 ? /Guidance sample one/ : /Guidance sample two/)
      assert.doesNotMatch(req.system, /Different meaning|filtered-marker|auth\.openai\.com/)
      assert.doesNotMatch(req.user, /Guidance sample/)
      imagePayload = req.images![0]!.base64
      const result = await complete({ ...target, providerId: provider, id: target.model }, req, signal,
        provider === 'codex-cli' ? { command, direct: true } : null, undefined, provider === 'claude-code' ? command : null)
      if (calls === 1) q.command(id, 'PAUSE')
      return result
    }, spawnRealReader(), validator(source, q), {
      tokenize: async () => assert.fail('image requests must not use a text-only tokenizer'),
      loadGuidance: async () => screenGuidance([
        ...(calls ? store.activeGuidance(source.projectId) : [initial]),
        correction('different', 'Different meaning', { ...titleNode, description: 'Unrelated' }),
        correction('large', 'x'.repeat(32768)),
        correction('unsafe', 'filtered-marker'),
        correction('auth', 'https://auth.openai.com/oauth/authorize'),
      ], async texts => texts.some(text => text.includes('filtered-marker') || containsAuthUrl(text))),
    }).finished

    await run()
    assert.equal(q.get(id).state, 'paused', q.get(id).error ?? undefined)
    assert.equal(calls, 1)
    const first = q.latest(id)!
    assert.equal(first.snapshot.coverage.processingComplete, false)
    const answer = Object.values(first.answers)[0]!
    assert.equal(answer.stage, 'vision:extract')
    assert.deepEqual(answer.request?.examples, [
      { id: initial.id, fieldId: titleNode.id, meaning: fieldMeaning(titleNode), value: initial.candidate.value, grounded: false },
    ])
    assert.deepEqual(answer.request?.omissions, [
      { id: 'different', reason: 'incompatible' }, { id: 'large', reason: 'budget' },
    ])
    assert.doesNotMatch(JSON.stringify(first), /Synthetic previous excerpt|filtered-marker|auth\.openai\.com|Different meaning/)
    assert.ok(imagePayload.length > 100)
    assert.equal(answer.request?.imageRefs?.[0]?.sha256, sha256(Buffer.from(imagePayload, 'base64')))
    assert.ok(Number(answer.request?.budget?.counted) > 1500)
    assert.ok(!JSON.stringify(first).includes(imagePayload))
    assert.doesNotMatch(JSON.stringify(first), /image_url|data:image|base64|TARGET JSON SCHEMA/)
    assert.deepEqual(q.unknown(id), [])
    const saved = store.saveCorrection(id, first.snapshot.values[0]!.id, {
      expectedRevision: 0, snapshotVersion: q.get(id).version, action: 'EDITED', value: 'Guidance sample two', included: true,
    })
    assert.equal(saved.included, true)
    q.resume(id)
    await run()
    assert.equal(q.get(id).state, 'complete', q.get(id).error ?? undefined)
    assert.equal(calls, 1)
    assert.deepEqual(q.latest(id)!.answers, first.answers)
    const { snapshot } = q.latest(id)!
    assert.deepEqual(snapshot.records, records)
    assert.deepEqual(snapshot.coverage.incompletePages, [])
    assert.equal(snapshot.values[0]?.grounding, 'grounded')
    assert.equal(snapshot.values[0]?.evidence[0].producer.kind, 'box')
    assert.ok(snapshot.values[0]?.evidence[0].producer.boxes_pt.length > 0)
    assert.deepEqual(snapshot.recordScopes, article ? { 0: 'document' } : {
      0: { page: 1, line: 1, row: 0 }, 1: { page: 1, line: 2, row: 0 },
    })

    // A changed Reasoning destination must not charge Fields again. Explicitly
    // reprocessing one value must bypass that saved Fields window exactly once.
    for (const reprocess of [false, true]) {
      const current = q.get(id)
      const selectionId = randomUUID()
      const staged = q.stageSelection(id, current.controlVersion, {
        ...current.inputs, selectionId, reasoningTarget: { ...target, model: 'synthetic-reasoning' },
        options: buildValidatedOptions(strategy, current.inputs.options, { reader: 'vision-v1' }, 1, target),
      })
      const adopted = q.adoptSelection(id, staged.controlVersion, selectionId, reprocess ? [snapshot.values[0]!.id] : [])
      q.durableCommand(id, { id: randomUUID(), expectedVersion: adopted.controlVersion, action: 'resume' })
      await run()
      assert.equal(q.get(id).state, 'complete', q.get(id).error ?? undefined)
      assert.equal(calls, reprocess ? 2 : 1)
      if (reprocess) {
        const fresh = q.latest(id)!.answers
        assert.deepEqual(Object.keys(fresh), Object.keys(first.answers))
        const updated = Object.values(fresh)[0]!
        assert.notEqual(updated.promptDigest, answer.promptDigest)
        assert.equal(updated.request?.examples[0].id, saved.id)
        const history = store.history(id)
        assert.deepEqual(history.captures.map(c => c.inputDigest), [answer.promptDigest, updated.promptDigest])
      }
      const next = q.latest(id)!.snapshot
      assert.deepEqual(next.records, records)
      assert.deepEqual(next.recordScopes, snapshot.recordScopes)
      assert.equal(next.values[0]!.selectionId, reprocess ? selectionId : snapshot.values[0]!.selectionId)
      if (!article) assert.equal(next.values[1]!.selectionId, snapshot.values[1]!.selectionId)
    }
  })
}

function pdfJob(t: TestContext, pages: string[][], strategy: 'ARTICLE' | 'CATALOG', schemaNodes: SchemaNode[],
  { provider = 'vllm', startPage = 1, incompleteLayout = false, separateReasoning = false }: {
    provider?: ModelConfig['providerId']; startPage?: number; incompleteLayout?: boolean; separateReasoning?: boolean
  } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'free-reader-windows-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  migrate(db)
  const q = new Queue(db)
  db.exec(libraryTables)
  new Reviews(q)
  const pdf = join(root, 'source.pdf')
  const runDir = join(root, 'revision')
  const bytes = nativePdf(pages)
  writeFileSync(pdf, bytes)
  const layout = Object.fromEntries(pages.map((_, i) => [i + 1, ['Independent layout text']]))
  const { gen, sourceSha256, digest } = incompleteLayout
    ? buildRealRunDir(runDir, bytes, false)
    : buildMultiPageRunDir(runDir, layout, 'synthetic.pdf', bytes)
  const incompletePages = incompleteLayout ? [1] : []
  const source = {
    id: randomUUID(), documentId: randomUUID(), projectId: randomUUID(), sha256: sourceSha256,
    name: 'synthetic.pdf', generation: gen, digest, info: { incompletePages }, runDir, pdf,
  }
  const target = {
    id: randomUUID(), provider,
    model: provider === 'codex-cli' ? 'requested' : provider === 'claude-code' ? 'sonnet' : 'fields',
    baseUrl: provider === 'codex-cli' ? 'codex://local' : provider === 'claude-code' ? 'claude://local' : 'http://127.0.0.1:1/v1',
    contextTokens: 32768, maxTokens: 1024, credential: 'none' as const,
  }
  const reasoningTarget = { ...target, model: 'reasoning', contextTokens: 24576, maxTokens: 512 }
  const { id } = q.admit(randomUUID(), {
    projectId: source.projectId, sourceRevisionId: source.id, schemaRevisionId: randomUUID(), selectionId: randomUUID(),
    strategy, generation: gen, sourceSha256, sourceDigest: digest, sourceName: source.name, incompletePages,
    model: target.model, target, ...(separateReasoning ? { reasoningTarget } : {}), replayKeyVersion: 4, startPage,
    schema: { recordScope: strategy === 'ARTICLE' ? 'document' : 'records', recordDescription: 'Survey', schemaNodes },
    options: buildValidatedOptions(strategy, undefined, undefined, startPage, target),
  })
  return { id, q, source, target, reasoningTarget }
}

test('PDF reader verifies a calculation on the Reasoning route without corrections or the Fields answer', async t => {
  if (!existsSync(pythonExe)) return t.skip('Parsing service venv unavailable')
  const { id, q, source, target, reasoningTarget } = pdfJob(t, [['Earlier 100'], ['Later 125']], 'ARTICLE', [
    titleNode,
    { id: 'change', name: 'change', type: 'number', evidencePolicy: 'derived', calculation: 'difference' },
    { id: 'trend', name: 'trend', type: 'string', evidencePolicy: 'derived' },
  ], { separateReasoning: true })
  const roles: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    const independent = body.model === 'reasoning'
    assert.equal(body.max_tokens, independent ? 512 : 1024)
    const [system, user] = body.messages
    assert.equal(system.content.includes('INDEPENDENT CHECK'), independent)
    assert.equal(system.content.includes('Guidance sample'), !independent)
    assert.equal(system.content.includes('Synthetic previous excerpt'), !independent)
    assert.doesNotMatch(JSON.stringify(body), /Increasing|Stale reference/)
    assert.deepEqual(user.content.map(part => part.type), ['text', 'image_url', 'image_url'])
    assert.match(user.content[0].text, /\[S1\] Earlier 100/)
    assert.match(user.content[0].text, /\[S2\] Later 125/)
    const content = JSON.stringify({
      data: {
        title: 'Earlier',
        change: { left: { source: 2, quote: 'Later 125', number: '125' },
          right: { source: 1, quote: 'Earlier 100', number: '100' }, sources: [1, 2] },
        trend: { value: 'Increasing', sources: [1, 2] },
      },
      refs: [['title', 1, 1, 1]], more: false, cursor: null,
    })
    return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 300, completion_tokens: 50 } })
  })
  await start(q, q.claim()!, source, async role => {
    roles.push(role!)
    const dest = role === 'reasoning' ? reasoningTarget : target
    return (req, signal) => complete({ ...dest, providerId: dest.provider, id: dest.model }, req, signal)
  }, spawnRealReader(), validator(source, q), {
    loadGuidance: async () => roles.length
      ? [correction('new', 'Stale reference'), correction('foreign', 'Unrelated', { ...titleNode, id: 'other' })]
      : [correction('initial', 'Guidance sample')],
  }).finished
  assert.equal(q.get(id).state, 'complete', q.get(id).error ?? undefined)
  assert.deepEqual(roles, ['fields', 'reasoning'])
  const { answers, snapshot } = q.latest(id)!
  assert.deepEqual(snapshot.records, [{ title: 'Earlier', change: 25, trend: 'Increasing' }])
  const check = Object.values(answers).find(answer => answer.stage === 'vision:verification')!
  assert.deepEqual(check.request?.examples, [])
  assert.deepEqual(check.request?.omissions, [{ id: 'new', reason: 'stage' }, { id: 'foreign', reason: 'stage' }])
  assert.equal(check.request?.budget?.reserve, 512)
  assert.equal(check.request?.budget?.context, 24576)
  assert.doesNotMatch(JSON.stringify(check.request), /Guidance sample|Synthetic previous excerpt|Stale reference/)
  for (const field of ['change', 'trend']) {
    const value = snapshot.values.find(item => item.fieldId === field)!
    assert.deepEqual(value.evidence.map(link => link.producer.page), [1, 2])
    assert.ok(value.evidence.every(link => link.producer.support === 'supporting' && link.producer.boxes_pt.length))
  }
})

test('PDF reader starts near the requested page, refreshes guidance for continuation and merges in page order', async t => {
  if (!existsSync(pythonExe)) return t.skip('Parsing service venv unavailable')
  const { id, q, source } = pdfJob(t, [
    ['Title First'], ['Page two'], ['Page three'], ['Page four'], ['Title Last', 'Title End'],
  ], 'CATALOG', [titleNode], { startPage: 5 })
  const calls: string[] = []
  const run = () => start(q, q.claim()!, source, async () => async req => {
    const n = calls.length
    calls.push(req.stage)
    const page = n < 2 ? 5 : 1
    const line = n === 1 ? 2 : 1
    assert.deepEqual(req.imageRefs!.map(ref => ref.page), n < 2 ? [5] : [1, 2, 3, 4])
    assert.equal(req.system.includes('Initial example'), n === 0)
    assert.equal(req.system.includes('Follow-up example'), n === 1)
    const data = { records: [{ title: ['Last', 'End', 'First'][n] }] }
    return { text: JSON.stringify({ data, refs: [['records[0].title', page, line, line]],
      more: n === 0, cursor: n === 0 ? 'next row' : null, continues_prev: false }), inputTokens: 200, outputTokens: 35 }
  }, spawnRealReader(), validator(source, q), {
    loadGuidance: async () => calls.length < 2
      ? [correction('sample', calls.length ? 'Follow-up example' : 'Initial example')] : [],
  }).finished
  await run()
  assert.equal(q.get(id).state, 'complete', q.get(id).error ?? undefined)
  assert.deepEqual(calls, ['vision:extract', 'vision:continue', 'vision:extract'])
  const { snapshot, answers } = q.latest(id)!
  assert.deepEqual(snapshot.records, [{ title: 'First' }, { title: 'Last' }, { title: 'End' }])
  const continued = Object.values(answers).find(answer => answer.stage === 'vision:continue')!
  assert.equal(continued.request?.examples[0].value, 'Follow-up example')
  const current = q.get(id)
  const staged = q.stageSelection(id, current.controlVersion, { ...current.inputs, selectionId: randomUUID(), startPage: 1 })
  const adopted = q.adoptSelection(id, staged.controlVersion, staged.selectionId, [])
  q.durableCommand(id, { id: randomUUID(), expectedVersion: adopted.controlVersion, action: 'resume' })
  await run()
  assert.equal(q.get(id).state, 'complete', q.get(id).error ?? undefined)
  assert.equal(calls.length, 3)
  assert.deepEqual(q.latest(id)!.snapshot.records, snapshot.records)
})

test('PDF Catalog keeps the identity and ordinal of a prefix row when Change inputs moves its citation', async t => {
  if (!existsSync(pythonExe)) return t.skip('Parsing service venv unavailable')
  const { id, q, source, target } = pdfJob(t, [
    ['Identifier A', 'Repeated A'], ['Page two'], ['Page three'], ['Page four'], ['Identifier B'],
  ], 'CATALOG', [{ id: 'code', name: 'code', type: 'string', recordIdentity: true }])
  const windows: number[][] = []
  const run = () => start(q, q.claim()!, source, async () => async req => {
    const pages = req.imageRefs!.map(ref => ref.page)
    windows.push(pages)
    if (windows.length === 1) q.command(id, 'PAUSE')
    const page = pages[0]!
    const line = windows.length === 2 ? 2 : 1
    return { text: JSON.stringify({ data: { records: [{ code: page === 1 ? 'A' : 'B' }] },
      refs: [['records[0].code', page, line, line]], more: false, cursor: null, continues_prev: false }),
      inputTokens: 180, outputTokens: 28 }
  }, spawnRealReader(), validator(source, q)).finished
  await run()
  const paused = q.get(id)
  assert.equal(paused.state, 'paused', paused.error ?? undefined)
  const prefix = q.latest(id)!.snapshot
  assert.deepEqual(prefix.records, [{ code: 'A' }])
  assert.deepEqual(prefix.recordScopes, { 0: { page: 1, line: 1, row: 0 } })
  assert.equal(prefix.coverage.processingComplete, false)
  const model = 'updated-fields'
  const staged = q.stageSelection(id, paused.controlVersion, {
    ...paused.inputs, selectionId: randomUUID(), model, target: { ...target, model },
  })
  const adopted = q.adoptSelection(id, staged.controlVersion, staged.selectionId, [])
  q.durableCommand(id, { id: randomUUID(), expectedVersion: adopted.controlVersion, action: 'resume' })
  await run()
  assert.equal(q.get(id).state, 'complete', q.get(id).error ?? undefined)
  assert.deepEqual(windows, [[1, 2, 3, 4], [1, 2, 3, 4], [5]])
  const final = q.latest(id)!.snapshot
  assert.deepEqual(final.records, [{ code: 'A' }, { code: 'B' }])
  assert.deepEqual(final.recordScopes, { ...prefix.recordScopes, 1: { page: 5, line: 1, row: 0 } })
  assert.equal(final.values.find(v => v.modelValue === 'A')!.id, prefix.values[0]!.id)
  assert.deepEqual(q.latest(id, paused.version)!.snapshot, prefix)
})

test('PDF cuts replay across Reasoning changes on both sides of an explicit reprocessing boundary', async t => {
  if (!existsSync(pythonExe)) return t.skip('Parsing service venv unavailable')
  const { id, q, source, reasoningTarget } = pdfJob(t, [
    ['Title First', 'Title Second'], ['Title Last'],
  ], 'CATALOG', [titleNode])
  const calls: string[] = []
  const partial = '{"data":{"records":[{"title":"First"}]},"refs":[["records[0].title",1,1,1]],"cursor":"next","more":'
  const run = () => start(q, q.claim()!, source, async () => async req => {
    const pages = req.imageRefs!.map(ref => ref.page)
    calls.push(req.stage + '/' + pages.join(','))
    const usage = { inputTokens: 150, outputTokens: 35 }
    if (pages.length > 1) return { ...usage, finish: 'length', text: '{"data":{"discarded fragment' }
    if (req.stage === 'vision:extract' && pages[0] === 1) {
      q.command(id, 'PAUSE')
      return { ...usage, finish: 'length', text: partial }
    }
    const line = pages[0] === 1 ? 2 : 1
    const data = { records: [{ title: pages[0] === 1 ? 'Second' : 'Last' }] }
    return { ...usage, text: JSON.stringify({ data, refs: [['records[0].title', pages[0], line, line]],
      more: false, cursor: null, continues_prev: false }) }
  }, spawnRealReader(), validator(source, q)).finished
  for (const reprocess of [false, true]) {
    if (reprocess) {
      const current = q.get(id)
      const staged = q.stageSelection(id, current.controlVersion, { ...current.inputs, selectionId: randomUUID() })
      const adopted = q.adoptSelection(id, staged.controlVersion, staged.selectionId, [q.latest(id)!.snapshot.values[0]!.id])
      q.durableCommand(id, { id: randomUUID(), expectedVersion: adopted.controlVersion, action: 'resume' })
    }
    await run()
    const paused = q.get(id)
    assert.equal(paused.state, 'paused', paused.error ?? undefined)
    assert.deepEqual(calls.splice(0), ['vision:extract/1,2', 'vision:extract/1'])
    const checkpoint = q.latest(id)!
    assert.doesNotMatch(JSON.stringify(checkpoint), /discarded fragment/)
    const cuts = Object.values(checkpoint.answers)
    assert.equal(cuts.length, 2)
    assert.ok(cuts.every(item => item.finish === 'length'))
    assert.equal(cuts.find(item => item.request?.imageRefs?.length === 2)!.text, '')
    assert.equal(cuts.find(item => item.request?.imageRefs?.length === 1)!.text, partial)
    q.resume(id, { ...paused.inputs, selectionId: randomUUID(),
      reasoningTarget: { ...reasoningTarget, model: reprocess ? 'another-reasoner' : 'reasoner' } })
    await run()
    assert.equal(q.get(id).state, 'complete', q.get(id).error ?? undefined)
    assert.deepEqual(calls.splice(0), ['vision:continue/1', 'vision:extract/2'])
    assert.deepEqual(q.latest(id)!.snapshot.records, [{ title: 'First' }, { title: 'Second' }, { title: 'Last' }])
  }
})

test('PDF Retry asks again for an unusable one-page cut without repeating the paid split', async t => {
  if (!existsSync(pythonExe)) return t.skip('Parsing service venv unavailable')
  const { id, q, source, target } = pdfJob(t, [['Title First'], ['Title Second']], 'CATALOG', [titleNode])
  const calls: number[][] = []
  t.mock.method(globalThis, 'fetch', async () => {
    const pages = calls.at(-1)!
    const data = { records: [{ title: pages[0] === 1 ? 'First' : 'Second' }] }
    const cut = ['', '{"data":{"records":[{"title":"unusable'][calls.length - 1]
    const content = cut ?? JSON.stringify({ data, refs: [['records[0].title', pages[0], 1, 1]],
      more: false, cursor: null, continues_prev: false })
    return Response.json({ choices: [{ message: { content }, finish_reason: cut === undefined ? 'stop' : 'length' }],
      usage: { prompt_tokens: 150, completion_tokens: 35 } })
  })
  const run = () => start(q, q.claim()!, source, async () => async (req, signal) => {
    calls.push(req.imageRefs!.map(ref => ref.page))
    return complete({ ...target, providerId: target.provider, id: target.model }, req, signal)
  }, spawnRealReader(), validator(source, q)).finished
  await run()
  const failed = q.get(id)
  assert.equal(failed.state, 'failed')
  assert.equal(failed.error, 'invalid_answer')
  assert.deepEqual(calls, [[1, 2], [1]])
  assert.equal(Object.keys(q.latest(id)!.answers).length, 1)
  assert.doesNotMatch(JSON.stringify(q.latest(id)), /unusable/)
  q.durableCommand(id, { id: randomUUID(), expectedVersion: failed.controlVersion, action: 'retry' }, { clearUnknown: true })
  await run()
  assert.equal(q.get(id).state, 'complete', q.get(id).error ?? undefined)
  assert.deepEqual(calls, [[1, 2], [1], [1], [2]])
  assert.deepEqual(q.latest(id)!.snapshot.records, [{ title: 'First' }, { title: 'Second' }])
})

test('PDF reader checkpoints a paid window before a guidance refresh failure and retries only the continuation', async t => {
  if (!existsSync(pythonExe)) return t.skip('Parsing service venv unavailable')
  const { id, q, source } = pdfJob(t, [['Title First', 'Title Last']], 'CATALOG', [titleNode])
  const stages: string[] = []
  const run = () => start(q, q.claim()!, source, async () => async req => {
    stages.push(req.stage)
    const first = req.stage === 'vision:extract'
    assert.equal(req.system.includes('Original example'), first)
    const line = first ? 1 : 2
    return {
      text: JSON.stringify({ data: { records: [{ title: first ? 'First' : 'Last' }] },
        refs: [['records[0].title', 1, line, line]], more: first, cursor: first ? 'next row' : null,
        continues_prev: false }),
      inputTokens: 180, outputTokens: 30,
    }
  }, spawnRealReader(), validator(source, q), {
    loadGuidance: async () => {
      if (stages.length === 0) return [correction('old', 'Original example')]
      if (q.get(id).version === 0) throw Error('keyring_unavailable')
      return []
    },
  }).finished
  await run()
  assert.equal(q.get(id).error, 'keyring_unavailable')
  assert.deepEqual(stages, ['vision:extract'])
  const prefix = q.latest(id)!.snapshot
  assert.deepEqual(prefix.records, [{ title: 'First' }])
  assert.equal(prefix.coverage.processingComplete, false)
  assert.deepEqual(prefix.coverage.incompletePages, [1])
  assert.equal(prefix.values[0]?.evidence[0].producer.kind, 'box')
  assert.equal(Object.keys(q.latest(id)!.answers).length, 1)
  assert.deepEqual(q.unknown(id), [])
  q.resume(id)
  await run()
  assert.equal(q.get(id).state, 'complete', q.get(id).error ?? undefined)
  assert.deepEqual(stages, ['vision:extract', 'vision:continue'])
  assert.equal(q.latest(id)!.snapshot.values[0]!.id, prefix.values[0]!.id)
  assert.deepEqual(q.latest(id)!.snapshot.records, [{ title: 'First' }, { title: 'Last' }])
})

test('E2E: live SSE partial fields use the real reader, stay out of SQLite and yield to the verified snapshot', async t => {
  if (!existsSync(pythonExe)) return t.skip('Parsing service venv unavailable')
  const runDir = mkdtempSync(join(tmpdir(), 'free-worker-stream-'))
  t.after(() => rmSync(runDir, { recursive: true, force: true }))
  const { gen, sourceSha256, digest } = buildRealRunDir(runDir)
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  migrate(db)
  const q = new Queue(db)
  const source = {
    id: randomUUID(), documentId: randomUUID(), projectId: randomUUID(), sha256: sourceSha256,
    name: 'article.pdf', generation: gen, digest, info: { incompletePages: [] }, runDir, pdf: '',
  }
  const partial = Promise.withResolvers<void>()
  const closed = Promise.withResolvers<void>()
  const views: any[] = []
  const wait = (p: Promise<void>) => Promise.race([p, new Promise(resolve => setTimeout(resolve, 3_000).unref())])
  let fieldCalls = 0
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    const schema = body.response_format.json_schema.schema
    const usage = { prompt_tokens: 90, completion_tokens: 18 }
    if (!body.stream) {
      const content = answerRealArticleRequest({ stage: 'grounding', schema }, 'Atlante')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }], usage }))
      return
    }
    fieldCalls++
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    const event = data => res.write('data: ' + JSON.stringify({ model: body.model, ...data }) + '\n\n')
    for (const [content, ready] of [['{"title":"Atla', partial.promise], ['nte"}', closed.promise]] as const) {
      const logprobs = { content: [{ bytes: [...Buffer.from(content)], logprob: -0.5 }] }
      event({ choices: [{ index: 0, delta: { content }, logprobs }] })
      await wait(ready)
    }
    event({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
    event({ choices: [], usage })
    res.end('data: [DONE]\n\n')
  })
  await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready))
  t.after(() => { server.closeAllConnections(); server.close() })
  const { port } = server.address() as { port: number }
  const target = {
    id: randomUUID(), provider: 'vllm' as const, model: 'nvidia/Qwen3.8-27B-NVFP4',
    baseUrl: 'http://127.0.0.1:' + port + '/route/v1',
    contextTokens: 32768, maxTokens: 4096, credential: 'none' as const,
  }
  const config = { ...target, providerId: target.provider, id: target.model }
  const admit = () => q.admit(randomUUID(), {
    projectId: source.projectId, sourceRevisionId: source.id, schemaRevisionId: randomUUID(), selectionId: randomUUID(),
    strategy: 'ARTICLE', generation: gen, sourceSha256, sourceDigest: digest, sourceName: source.name, incompletePages: [],
    model: target.model, target, replayKeyVersion: 3,
    schema: { recordScope: 'document', recordDescription: 'Article',
      schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }] },
    options: { strategy: 'article', article: REFERENCE_ARTICLE },
  }).id
  db.exec(libraryTables)
  new Reviews(q)
  const id = admit()
  const store = new DurableStore(q)
  const worker = start(q, q.claim()!, source, async () => (req, signal) => complete(config, req, signal),
    spawnRealReader(), validator(source, q), {
      screenPreview: async () => false,
      onProgress: live => {
        if (!live.fieldPreview?.length) return
        const state = store.read(id, live)
        views.push({ state, live, stale: store.read(id, { ...live, previewAttempt: randomUUID() }) })
        if (state.fieldPreview?.[0]?.values.title === 'Atla') partial.resolve()
        if (state.fieldPreview?.[0]?.values.title === 'Atlante') closed.resolve()
      },
    })
  await worker.finished
  assert.equal(q.get(id).state, 'complete', q.get(id).error ?? undefined)
  assert.equal(fieldCalls, 1)
  assert.deepEqual(views.map(v => v.state.fieldPreview[0].values.title), ['Atla', 'Atlante'])
  assert.deepEqual(views.map(v => v.state.fieldPreview[0].open), [[['title']], []])
  assert.ok(views.every(v => !v.stale.fieldPreview && v.state.snapshotVersion === 0))
  assert.equal(store.read(id, views[0].live).fieldPreview, undefined)
  const packet = q.latest(id)!
  assert.deepEqual(packet.snapshot.records, [{ title: 'Atlante' }])
  assert.doesNotMatch(JSON.stringify(packet), /fieldPreview|fieldDelta|"Atla"/)
  assert.ok(Object.values(packet.answers).some(answer => answer.reviewTokens?.length === 2))
})

test('E2E: vLLM counts the actual Article prompt, pins its template on pause, and rejects usage drift', async (t) => {
  if (!existsSync(pythonExe)) return t.skip('Parsing service venv unavailable')
  const runDir = mkdtempSync(join(tmpdir(), 'free-worker-tokenize-'))
  t.after(() => rmSync(runDir, { recursive: true, force: true }))
  const { gen, sourceSha256, digest } = buildRealRunDir(runDir)
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  migrate(db)
  const q = new Queue(db)
  const source = {
    id: randomUUID(), documentId: randomUUID(), projectId: randomUUID(), sha256: sourceSha256,
    name: 'article.pdf', generation: gen, digest, info: { incompletePages: [] }, runDir, pdf: '',
  }
  const counts = new Set<string>()
  const completions: string[] = []
  let revision = 1, promptTokens = 90
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    const key = JSON.stringify([body.model, body.messages, body.chat_template_kwargs])
    res.writeHead(200, { 'content-type': 'application/json' })
    if (req.url === '/route/tokenize') {
      counts.add(key)
      res.end(JSON.stringify({ count: 90, max_model_len: 16384, tokens: Array(90).fill(revision) }))
      return
    }
    assert.equal(req.url, '/route/v1/chat/completions')
    assert.ok(counts.has(key), 'completion must exactly match a counted request')
    completions.push(key)
    const schema = body.response_format.json_schema.schema
    const content = answerRealArticleRequest({ stage: schema.properties.title ? 'document' : 'grounding', schema }, 'Atlante')
    const logprobs = body.logprobs ? { content: [{ bytes: [...Buffer.from(content)], logprob: -0.5 }] } : undefined
    res.end(JSON.stringify({ model: body.model, choices: [{ message: { content }, finish_reason: 'stop', logprobs }],
      usage: { prompt_tokens: promptTokens, completion_tokens: 18 } }))
  })
  await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready))
  t.after(() => { server.closeAllConnections(); server.close() })
  const { port } = server.address() as { port: number }
  const target = {
    id: randomUUID(), provider: 'vllm' as const, model: 'nvidia/Qwen3.8-27B-NVFP4',
    baseUrl: 'http://127.0.0.1:' + port + '/route/v1',
    contextTokens: 32768, maxTokens: 4096, credential: 'none' as const,
  }
  const config = { ...target, providerId: target.provider, id: target.model }
  const admit = () => q.admit(randomUUID(), {
    projectId: source.projectId, sourceRevisionId: source.id, schemaRevisionId: randomUUID(), selectionId: randomUUID(),
    strategy: 'ARTICLE', generation: gen, sourceSha256, sourceDigest: digest, sourceName: source.name, incompletePages: [],
    model: target.model, target, replayKeyVersion: 3,
    schema: { recordScope: 'document', recordDescription: 'Article',
      schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }] },
    options: { strategy: 'article', article: REFERENCE_ARTICLE },
  }).id
  const run = async (id: string, pause = false) => {
    const worker = start(q, q.claim()!, source, async () => async (request, signal) => {
      const result = await complete(config, request, signal)
      if (pause) {
        q.command(id, 'PAUSE')
        worker.control('PAUSE')
      }
      return result
    }, spawnRealReader(), validator(source, q), {
      tokenize: (role, payload, signal) => {
        assert.equal(role, 'fields')
        return tokenize(config, payload, signal)
      },
    })
    await worker.finished
  }

  const id = admit()
  await run(id, true)
  assert.equal(q.get(id).state, 'paused', q.get(id).error ?? undefined)
  assert.equal(completions.length, 1)
  const budget = Object.values(q.latest(id)!.answers)[0].request!.budget as Record<string, unknown>
  assert.equal(budget.source, 'vllm:/tokenize')
  assert.equal(budget.counted, 90)
  assert.equal(budget.context, 16384)
  assert.equal(Object.keys(budget.tokenizers as object).length, 1)
  assert.equal(Object.values(q.latest(id)!.answers)[0].reviewTokens?.[0][1], -0.5)
  assert.equal(q.latest(id)!.snapshot.reviewChecks, undefined, 'partial snapshots are never assessed')
  assert.deepEqual(q.unknown(id), [])
  revision++
  q.resume(id)
  await run(id)
  assert.equal(q.get(id).error, 'invalid_budget')
  assert.equal(completions.length, 1)
  revision--
  q.resume(id)
  await run(id)
  assert.equal(q.get(id).state, 'complete', q.get(id).error ?? undefined)
  assert.equal(new Set(completions).size, completions.length)
  assert.deepEqual(q.latest(id)!.snapshot.records, [{ title: 'Atlante' }])
  const finished = q.latest(id)!.snapshot
  const checks = finished.reviewChecks as Record<string, { judgments: unknown[] }>
  assert.deepEqual(checks[finished.values[0].id].judgments[0], {
    path: ['records', 0, 'title'], technique: 'token', status: 'ok', label: 0,
  }, 'a resumed extraction retains the calibrated reading through its fresh grounding call')
  promptTokens++
  const drift = admit()
  await run(drift)
  assert.equal(q.get(drift).error, 'invalid_budget')
  assert.deepEqual(q.unknown(drift), [])
  assert.equal(q.get(drift).version, 0)
})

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
  assert.equal(titleVal1.check, undefined, 'review never changes retained producer values')
  const assessed = store.page(job.id)
  assert.equal(assessed.assessmentVersion, 1)
  assert.equal(assessed.values[0]?.check?.protocol, 2)
  assert.deepEqual(assessed.values[0]?.check?.judgments.map(j => [j.status, j.label]),
    [['unavailable', null], ['unavailable', null]], 'Codex has no logprobs and one value has no cohort')
  assert.equal(store.page(job.id, { assessmentVersion: 0 }).values[0]?.check, undefined)
  assert.throws(() => store.page(job.id, { assessmentVersion: 2 }), /invalid_request/)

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

function buildMultiPageRunDir(dir: string, pagesTexts: Record<number, string[]>, sourceName: string, pdfBytes?: Buffer) {
  const gen = '20261218T090000.000000Z-e2edual1'
  const sourceSha256 = sha256(pdfBytes ?? Buffer.from(`%PDF-1.6\n${sourceName}\n%%EOF`))
  const pagesDir = join(dir, 'result', 'pages')
  mkdirSync(pagesDir, { recursive: true })
  const hashes: Record<string, string> = {}
  const pageEntries: Record<string, { sha256: string; complete: boolean }> = {}
  const sortedPages = Object.entries(pagesTexts)
    .map(([p, texts]) => [Number(p), texts] as const)
    .sort((a, b) => a[0] - b[0])
  for (const [pageNum, texts] of sortedPages) {
    const segments = texts.map((text, i) => ({
      text,
      html: null,
      markdown: null,
      label: 'text',
      confidence: null,
      status: 'ok',
      unit: 0,
      crop: null,
      bbox_px: [72.0, 64.0 + i * 32.0, 500.0, 80.0 + i * 32.0],
      bbox_pt: [72.0, 64.0 + i * 32.0, 500.0, 80.0 + i * 32.0],
      extent: 'block',
    }))
    const pageObj = {
      generation: gen,
      page: pageNum,
      size_pt: [595.0, 842.0],
      units: [{ index: 0, kind: 'pdf_page', bbox_pt: [0.0, 0.0, 595.0, 842.0], crops: [] }],
      segments,
      markdown: texts.join('\n\n'),
      complete: true,
      warnings: [],
    }
    const pageJson = JSON.stringify(pageObj)
    writeFileSync(join(pagesDir, `${pageNum}.json`), pageJson, 'utf8')
    const pageHash = sha256(pageJson)
    hashes[String(pageNum)] = pageHash
    pageEntries[String(pageNum)] = { sha256: pageHash, complete: true }
  }
  const digest = sha256(
    '{"pages":{' +
      Object.keys(hashes)
        .sort()
        .map((k) => JSON.stringify(k) + ':' + JSON.stringify(hashes[k]))
        .join(',') +
      '}}',
  )
  const recipe = { source_sha256: sourceSha256, selection: 'all', ingest_digest: '0'.repeat(64) }
  const manifest = {
    result_version: 5,
    generation: gen,
    digest,
    fingerprint: sha256(canonicalJson(recipe)),
    recipe,
    source_name: sourceName,
    page_count: sortedPages.length,
    effective: {},
    status: 'success',
    pages: pageEntries,
    incomplete: null,
    started: '2026-12-18T09:00:00Z',
    seconds: 0.1,
    tokens: {},
  }
  writeFileSync(join(dir, 'result', 'result.json'), JSON.stringify(manifest), 'utf8')
  return { gen, sourceSha256, digest }
}

async function startOpenAiMockServer(
  t: { after: (fn: () => void | Promise<void>) => void },
  answerFn: (payload: {
    model: string
    messages: Array<{ role: string; content: string }>
    user: string
    schema: Record<string, unknown>
  }) => string,
) {
  const hits: Array<{ model: string; user: string; schema: Record<string, unknown> }> = []
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    let body = ''
    for await (const c of req) body += c
    const parsed = JSON.parse(body) as {
      model: string
      messages: Array<{ role: string; content: string }>
      response_format?: { json_schema?: { schema?: Record<string, unknown> } }
    }
    const schema = parsed.response_format?.json_schema?.schema ?? {}
    const userMsg = parsed.messages.find((m) => m.role === 'user')?.content ?? ''
    hits.push({ model: parsed.model, user: userMsg, schema })
    const content = answerFn({ model: parsed.model, messages: parsed.messages, user: userMsg, schema })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        model: parsed.model,
        choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 90, completion_tokens: 24 },
      }),
    )
  })
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
  })
  const addr = server.address() as { port: number }
  return { baseUrl: `http://127.0.0.1:${addr.port}/v1`, hits }
}

function answerCatalogBySchema(
  schema: Record<string, unknown>,
  user: string,
  markers: Record<string, string>,
  edition: string,
): string {
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>
  if ('places' in props) {
    const places: Array<[string, string, string]> = []
    for (const line of user.split(/\r?\n/)) {
      if (!line.startsWith('[L')) continue
      const end = line.indexOf(']')
      if (end < 0) continue
      const lineId = line.slice(1, end).split(/\s+/)[0]!
      const body = line.slice(end + 1).trim()
      for (const marker of Object.keys(markers)) {
        if (body.includes(marker)) {
          places.push([lineId, 'record', marker])
        }
      }
    }
    return JSON.stringify({ places, begins_inside_record: false, ends_inside_record: false })
  }
  if ('children' in props) {
    return JSON.stringify({ children: [] })
  }
  if ('edition' in props) {
    const edSpec = props.edition as { properties?: Record<string, unknown> }
    if (edSpec.properties && 'value' in edSpec.properties) {
      return JSON.stringify({ edition: { value: edition, quote: 'Catalog Edition 1924' } })
    }
    return JSON.stringify({ edition })
  }
  let matched: string | null = null
  for (const [marker, val] of Object.entries(markers)) {
    if (user.includes(marker)) {
      matched = val
      break
    }
  }
  if ('fields' in props) {
    const out: Record<string, unknown> = { fields: { title: matched } }
    if ('spans' in props) out.spans = []
    return JSON.stringify(out)
  }
  const titleSpec = props.title as { properties?: Record<string, unknown> } | undefined
  if (titleSpec?.properties && 'value' in titleSpec.properties) {
    return JSON.stringify({ title: matched !== null ? { value: matched, quote: matched } : null })
  }
  return JSON.stringify({ title: matched })
}

for (const mode of ['stream', 'length', 'retry', 'second-loop'] as const) {
  test('E2E: vLLM ' + mode + ' loop checkpoints one bounded recovery with the original guidance', async t => {
    if (!existsSync(pythonExe)) return t.skip('Parsing service venv unavailable')
    const runDir = mkdtempSync(join(tmpdir(), 'free-loop-'))
    t.after(() => rmSync(runDir, { recursive: true, force: true }))
    const { gen, sourceSha256, digest } = buildMultiPageRunDir(runDir, { 1: ['Entry 1: Alpha artifact'] }, 'catalog.pdf')
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    migrate(db)
    const q = new Queue(db)
    new Reviews(q)
    const store = new DurableStore(q)
    const source = {
      id: randomUUID(), documentId: randomUUID(), projectId: randomUUID(), sha256: sourceSha256,
      name: 'catalog.pdf', generation: gen, digest, info: { incompletePages: [] }, runDir, pdf: '',
    }
    const target = {
      id: randomUUID(), provider: 'vllm' as const, model: 'test-model', baseUrl: 'http://127.0.0.1:1/v1',
      contextTokens: 32768, maxTokens: 1024, credential: 'none' as const,
    }
    const config = { ...target, providerId: target.provider, id: target.model }
    const title = { id: 'f-title', name: 'title', type: 'string' as const }
    const { id } = q.admit(randomUUID(), {
      projectId: source.projectId, sourceRevisionId: source.id, schemaRevisionId: randomUUID(), selectionId: randomUUID(),
      strategy: 'CATALOG', generation: gen, sourceSha256, sourceDigest: digest, sourceName: source.name, incompletePages: [],
      model: target.model, target, replayKeyVersion: 3, catalogConcurrency: 1,
      schema: { recordScope: 'records', recordDescription: 'Museum catalog entries', schemaNodes: [title] },
      options: { strategy: 'catalog', unified: { defaults: 12, entry_version: 13 } },
    })
    const requests: any[] = []
    let stage = '', content = '', pause: () => void
    let guidance = [{ id: 'corr', included: true, candidate: { id: 'example', fieldId: title.id, node: title,
      meaning: fieldMeaning(title), value: 'Earlier example', grounded: false } }]
    const usage = { prompt_tokens: 90, completion_tokens: 22 }
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const body = JSON.parse(init.body)
      if (stage === 'entry') {
        requests.push(body)
        if ((mode === 'retry' || mode === 'second-loop') && requests.length === 2) {
          const truncated = mode === 'retry' ? '{' : '{               '
          return Response.json({ choices: [{ message: { content: truncated }, finish_reason: 'length' }], usage })
        }
        if (requests.length === 1) {
          guidance = []
          if (mode === 'stream') {
            pause()
            const event = JSON.stringify({ choices: [{ index: 0, delta: { content: ' '.repeat(256) } }] })
            return new Response('data: ' + event + '\n\n', { headers: { 'content-type': 'text/event-stream' } })
          }
          return Response.json({ choices: [{ message: { content: '{       ' }, finish_reason: 'length' }], usage })
        }
      }
      return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }], usage })
    })
    const run = async () => {
      const handle = start(q, q.claim()!, source, async () => async (request, signal) => {
        stage = request.stage
        content = answerCatalogBySchema(request.schema!, request.user, { 'Entry 1:': 'Alpha artifact' }, '')
        return complete(config, request, signal)
      }, spawnRealReader(), validator(source, q), {
        loadGuidance: async () => guidance,
        tokenize: async () => ({ context: 32768, count: 90, fingerprint: 'f'.repeat(64) }),
      })
      pause = () => { q.command(id, 'PAUSE'); handle.control('PAUSE') }
      await handle.finished
    }
    await run()
    if (mode === 'stream') {
      assert.equal(q.get(id).state, 'paused', q.get(id).error ?? undefined)
      assert.equal(requests.length, 1)
      assert.deepEqual(q.unknown(id), [])
      assert.ok(Object.values(q.latest(id)!.answers).some(a => a.whitespaceLoop === 'stream'))
      q.resume(id)
      await run()
    }
    if (mode === 'retry' || mode === 'second-loop') {
      assert.equal(q.get(id).state, 'failed')
      assert.equal(requests.length, 2, 'bounded truncation must not trigger another automatic retry')
      const records = store.history(id).captures.filter(c => c.descriptor.stage === 'entry')
      assert.equal(records.length, 2)
      assert.deepEqual(records[1].output, { whitespaceRecovery: true, inputTokens: 90, outputTokens: 22, finish: 'length',
        ...(mode === 'second-loop' && { whitespaceLoop: 'length' }) })
      assert.deepEqual(q.unknown(id), [])
      q.resume(id)
      await run()
      assert.deepEqual(requests[2], requests[1])
    }
    assert.equal(q.get(id).state, 'complete', q.get(id).error ?? undefined)
    assert.equal(requests.length, mode === 'retry' || mode === 'second-loop' ? 3 : 2)
    assert.ok(requests[0].response_format)
    assert.match(requests[0].messages[0].content, /Earlier example/)
    assert.equal(requests[1].response_format, undefined)
    assert.match(requests[1].structured_outputs.grammar, /root.*::=/)
    assert.equal(requests[1].max_tokens, requests[0].max_tokens)
    assert.deepEqual(requests[1].messages, requests[0].messages)
    assert.deepEqual(q.latest(id)!.snapshot.records, [{ title: 'Alpha artifact' }])
    const events = store.history(id).captures.filter(c => c.descriptor.stage === 'entry')
    assert.equal(events.length, requests.length)
    assert.equal(events[0].inputDigest, events[1].inputDigest)
    assert.deepEqual(events[0].request, events[1].request)
    assert.deepEqual(events[0].output, { whitespaceLoop: mode === 'stream' ? 'stream' : 'length', finish: 'length',
      inputTokens: mode === 'stream' ? null : 90, outputTokens: mode === 'stream' ? null : 22 })
    assert.deepEqual(events.at(-1)!.output, { whitespaceRecovery: true, inputTokens: 90, outputTokens: 22 })
  })
}

test('E2E: real dual-role (fields + reasoning) Node worker.ts + transport.ts complete() <-> real Python reader.py across two HTTP servers with replayKeyVersion 3 and single-role switch reuse', async (t) => {
  if (!existsSync(pythonExe)) {
    t.skip(`Parsing service Python venv not found at ${pythonExe}`)
    return
  }

  let activeMarkers: Record<string, string> = {
    'Entry 1:': 'Alpha artifact',
    'Entry 2:': 'Beta artifact',
  }
  let activeEdition = 'Edition 1924'

  const fieldsServer = await startOpenAiMockServer(t, ({ schema, user }) =>
    answerCatalogBySchema(schema, user, activeMarkers, activeEdition),
  )
  const reasoningServer = await startOpenAiMockServer(t, ({ schema, user }) =>
    answerCatalogBySchema(schema, user, activeMarkers, activeEdition),
  )

  const runDir = mkdtempSync(join(tmpdir(), 'free-worker-reader-dual-e2e-'))
  t.after(() => rmSync(runDir, { recursive: true, force: true }))
  const { gen, sourceSha256, digest } = buildMultiPageRunDir(
    runDir,
    {
      1: ['Catalog Edition 1924', 'Entry 1: Alpha artifact'],
      2: ['Entry 2: Beta artifact'],
    },
    'catalog-dual.pdf',
  )

  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  migrate(db)
  const q = new Queue(db)
  new Reviews(q)

  const projectId = randomUUID()
  const sourceRevisionId = randomUUID()
  const schemaRevisionId = randomUUID()
  const fieldsTarget = {
    id: randomUUID(),
    provider: 'openai-compatible' as const,
    model: 'fields-model',
    baseUrl: fieldsServer.baseUrl,
    contextTokens: 128_000,
    maxTokens: 8_192,
    credential: 'none' as const,
  }
  const reasoningTarget = {
    id: randomUUID(),
    provider: 'openai-compatible' as const,
    model: 'reasoning-model',
    baseUrl: reasoningServer.baseUrl,
    contextTokens: 200_000,
    maxTokens: 16_384,
    credential: 'none' as const,
  }
  const source = {
    id: sourceRevisionId,
    documentId: randomUUID(),
    projectId,
    sha256: sourceSha256,
    name: 'catalog-dual.pdf',
    generation: gen,
    digest,
    info: { incompletePages: [] },
    runDir,
    pdf: '',
  }
  const catalogSchema = {
    recordScope: 'records' as const,
    recordDescription: 'Museum catalog entries',
    schemaNodes: [
      { id: 'f-title', name: 'title', type: 'string' as const },
      { id: 'f-edition', name: 'edition', type: 'string' as const, valueSource: 'document' as const },
    ],
  }
  const baseInputs = {
    projectId,
    sourceRevisionId,
    schemaRevisionId,
    selectionId: randomUUID(),
    strategy: 'CATALOG',
    generation: gen,
    sourceSha256,
    sourceDigest: digest,
    sourceName: 'catalog-dual.pdf',
    incompletePages: [],
    model: fieldsTarget.model,
    catalogConcurrency: 1,
    target: fieldsTarget,
    reasoningTarget,
    replayKeyVersion: 3,
    schema: catalogSchema,
    options: {
      strategy: 'catalog',
      unified: { defaults: 12, entry_version: 13 },
    },
  }

  const makeAuthorize = (fModel: string, rModel: string, observed: Array<{ role: string; stage: string; model: string }>) => {
    const fCfg: ModelConfig = {
      providerId: 'openai-compatible',
      id: fModel,
      baseUrl: fieldsServer.baseUrl,
      contextTokens: 128_000,
      maxTokens: 8_192,
    }
    const rCfg: ModelConfig = {
      providerId: 'openai-compatible',
      id: rModel,
      baseUrl: reasoningServer.baseUrl,
      contextTokens: 200_000,
      maxTokens: 16_384,
    }
    return async (role?: 'fields' | 'reasoning') => {
      const effectiveRole = role ?? 'fields'
      const cfg = effectiveRole === 'reasoning' ? rCfg : fCfg
      return async (req: Parameters<typeof complete>[1], signal: AbortSignal) => {
        observed.push({ role: effectiveRole, stage: req.stage, model: cfg.id })
        return complete(cfg, req, signal)
      }
    }
  }

  // --- Run 1: Full dual-role Catalog extraction (discovery -> reasoningServer, entry/document -> fieldsServer) ---
  const job = q.admit('e2e-dual-role-1', baseInputs)
  assert.equal(q.get(job.id).inputs.replayKeyVersion, 3)
  const claimed1 = q.claim()!
  const observed1: Array<{ role: string; stage: string; model: string }> = []
  const run1 = start(
    q,
    claimed1,
    source,
    makeAuthorize('fields-model', 'reasoning-model', observed1),
    spawnRealReader(),
    validator(source, q),
  )
  await run1.finished
  assert.equal(
    q.get(job.id).state,
    'complete',
    `run 1 failed with error=${q.get(job.id).error}, observed=${JSON.stringify(observed1)}, fHits=${fieldsServer.hits.length}, rHits=${reasoningServer.hits.length}, lastF=${JSON.stringify(fieldsServer.hits.at(-1)?.schema)}, lastR=${JSON.stringify(reasoningServer.hits.at(-1)?.schema)}`,
  )

  // Verify strict HTTP server isolation by role!
  assert.ok(reasoningServer.hits.length >= 1, 'reasoningServer must receive discovery call(s)')
  assert.ok(fieldsServer.hits.length >= 2, 'fieldsServer must receive entry + document calls')
  assert.ok(
    reasoningServer.hits.every((h) => {
      const p = h.schema.properties ?? {}
      return h.model === 'reasoning-model' && ('places' in p || 'children' in p)
    }),
    'reasoningServer must ONLY receive reasoning-model discovery requests',
  )
  assert.ok(
    fieldsServer.hits.every((h) => {
      const p = h.schema.properties ?? {}
      return h.model === 'fields-model' && !('places' in p) && !('children' in p)
    }),
    'fieldsServer must ONLY receive fields-model entry/document requests',
  )
  assert.ok(observed1.some((o) => o.role === 'reasoning' && o.stage === 'discovery'))
  assert.ok(observed1.some((o) => o.role === 'fields' && o.stage === 'entry'))
  assert.ok(observed1.some((o) => o.role === 'fields' && o.stage === 'document'))

  const snap1 = q.latest(job.id)!
  assert.equal(snap1.snapshot.coverage.processingComplete, true)
  const titles1 = snap1.snapshot.values.filter((v) => v.fieldId === 'f-title').map((v) => v.modelValue).sort()
  assert.deepEqual(titles1, ['Alpha artifact', 'Beta artifact'])
  const edition1 = snap1.snapshot.values.find((v) => v.fieldId === 'f-edition')!
  assert.equal(edition1.modelValue, 'Edition 1924')

  // --- Run 2: Switch ONLY fields model (fields-model -> fields-model-v2) via adoptSelection reprocessing all values;
  //            reasoning discovery MUST be reused 100% via priorAnswers (0 new reasoningServer hits)! ---
  const reasoningHitsAfterRun1 = reasoningServer.hits.length
  const fieldsHitsAfterRun1 = fieldsServer.hits.length
  activeMarkers = { 'Entry 1:': 'Alpha v2', 'Entry 2:': 'Beta v2' }
  activeEdition = 'Edition 1924 v2'
  const fieldsTargetV2 = { ...fieldsTarget, model: 'fields-model-v2' }
  const head1 = q.get(job.id)
  const staged2 = q.stageSelection(job.id, head1.controlVersion, {
    ...baseInputs,
    selectionId: randomUUID(),
    model: fieldsTargetV2.model,
    target: fieldsTargetV2,
  })
  const allSnap1ValueIds = snap1.snapshot.values.map((v) => v.id)
  const adopted2 = q.adoptSelection(job.id, staged2.controlVersion, staged2.selectionId, allSnap1ValueIds)
  q.durableCommand(job.id, { id: randomUUID(), expectedVersion: adopted2.controlVersion, action: 'resume' })
  const claimed2 = q.claim()!
  const observed2: Array<{ role: string; stage: string; model: string }> = []
  const run2 = start(
    q,
    claimed2,
    source,
    makeAuthorize('fields-model-v2', 'reasoning-model', observed2),
    spawnRealReader(),
    validator(source, q),
  )
  await run2.finished
  assert.equal(q.get(job.id).state, 'complete', `run 2 failed with error=${q.get(job.id).error}`)

  assert.equal(
    reasoningServer.hits.length,
    reasoningHitsAfterRun1,
    `switching ONLY fields model MUST reuse prior reasoning discovery answers (0 new reasoningServer hits); observed2=${JSON.stringify(observed2)}`,
  )
  assert.ok(fieldsServer.hits.length > fieldsHitsAfterRun1, 'switching fields model must issue fresh fieldsServer calls')
  assert.ok(
    fieldsServer.hits.slice(fieldsHitsAfterRun1).every((h) => h.model === 'fields-model-v2'),
    'all new fieldsServer hits must use fields-model-v2',
  )
  assert.ok(observed2.length > 0 && observed2.every((o) => o.role === 'fields'))
  const snap2 = q.latest(job.id)!
  const titles2 = snap2.snapshot.values.filter((v) => v.fieldId === 'f-title').map((v) => v.modelValue).sort()
  assert.deepEqual(titles2, ['Alpha v2', 'Beta v2'])

  // --- Run 3: Pause mid-run on a dual-role job after Entry 1 & Document complete, then q.resume() switching ONLY
  //            reasoning model (reasoning-model -> reasoning-model-v2): worker.ts sends priorAnswers so discovery
  //            re-runs on reasoning-model-v2 while already-extracted fields answers are REUSED (never re-billed)! ---
  const pauseJobSource = { ...source, id: randomUUID(), documentId: randomUUID() }
  const pauseJob = q.admit('e2e-dual-pause-resume', {
    ...baseInputs,
    sourceRevisionId: pauseJobSource.id,
    selectionId: randomUUID(),
    model: fieldsTargetV2.model,
    target: fieldsTargetV2,
  })
  const pauseClaimed = q.claim()!
  const pauseObserved1: Array<{ role: string; stage: string; model: string }> = []
  let fieldsCountBeforePause = 0
  let paused = false
  let pauseRunHandle: ReturnType<typeof start> | undefined
  pauseRunHandle = start(
    q,
    pauseClaimed,
    pauseJobSource,
    async (role) => {
      const effectiveRole = role ?? 'fields'
      const cfg: ModelConfig =
        effectiveRole === 'reasoning'
          ? { providerId: 'openai-compatible', id: 'reasoning-model', baseUrl: reasoningServer.baseUrl, contextTokens: 200_000, maxTokens: 16_384 }
          : { providerId: 'openai-compatible', id: 'fields-model-v2', baseUrl: fieldsServer.baseUrl, contextTokens: 128_000, maxTokens: 8_192 }
      return async (req, signal) => {
        pauseObserved1.push({ role: effectiveRole, stage: req.stage, model: cfg.id })
        const reply = await complete(cfg, req, signal)
        if (effectiveRole === 'fields') {
          fieldsCountBeforePause += 1
          if (fieldsCountBeforePause === 1 && !paused) {
            paused = true
            q.command(pauseJob.id, 'PAUSE')
            pauseRunHandle?.control('PAUSE')
          }
        }
        return reply
      }
    },
    spawnRealReader(),
    validator(pauseJobSource, q),
  )
  await pauseRunHandle.finished
  assert.equal(q.get(pauseJob.id).state, 'paused', `pauseJob should pause cleanly, got state=${q.get(pauseJob.id).state} error=${q.get(pauseJob.id).error}`)
  assert.equal(fieldsCountBeforePause, 1, 'should pause right after 1 fields call was committed')

  const reasoningHitsBeforeResume = reasoningServer.hits.length
  const fieldsHitsBeforeResume = fieldsServer.hits.length
  const reasoningTargetV2 = { ...reasoningTarget, model: 'reasoning-model-v2' }
  q.resume(pauseJob.id, {
    ...q.get(pauseJob.id).inputs,
    selectionId: randomUUID(),
    reasoningTarget: reasoningTargetV2,
  })
  const resumeClaimed = q.claim()!
  const resumeObserved: Array<{ role: string; stage: string; model: string }> = []
  const resumeRun = start(
    q,
    resumeClaimed,
    pauseJobSource,
    makeAuthorize('fields-model-v2', 'reasoning-model-v2', resumeObserved),
    spawnRealReader(),
    validator(pauseJobSource, q),
  )
  await resumeRun.finished
  assert.equal(q.get(pauseJob.id).state, 'complete', `resume run failed with error=${q.get(pauseJob.id).error}`)

  // Discovery re-ran on reasoning-model-v2!
  const newReasoningHits = reasoningServer.hits.slice(reasoningHitsBeforeResume)
  assert.ok(newReasoningHits.length >= 1, 'switching reasoning model on resume must re-run discovery')
  assert.ok(newReasoningHits.every((h) => h.model === 'reasoning-model-v2'))
  // Already-committed fields call from before pause was REUSED via priorAnswers (total fields calls across pause+resume === Run 1's fields count, NOT repeated)!
  const newFieldsHits = fieldsServer.hits.slice(fieldsHitsBeforeResume)
  const totalFieldsCallsForPauseJob = fieldsCountBeforePause + newFieldsHits.length
  const run1FieldsCount = fieldsHitsAfterRun1
  assert.equal(
    totalFieldsCallsForPauseJob,
    run1FieldsCount,
    `switching ONLY reasoning model on resume MUST reuse the ${fieldsCountBeforePause} already-committed fields call(s) via priorAnswers (got ${totalFieldsCallsForPauseJob} vs ${run1FieldsCount})`,
  )
  assert.ok(newFieldsHits.every((h) => h.model === 'fields-model-v2'))
  const snapPause = q.latest(pauseJob.id)!
  assert.equal(snapPause.snapshot.coverage.processingComplete, true)
  const titlesPause = snapPause.snapshot.values.filter((v) => v.fieldId === 'f-title').map((v) => v.modelValue).sort()
  assert.deepEqual(titlesPause, ['Alpha v2', 'Beta v2'])

  // --- Run 4: Dual-role ARTICLE extraction (fields -> fieldsServer, grounding -> reasoningServer) ---
  const artRunDir = mkdtempSync(join(tmpdir(), 'free-worker-reader-dual-art-'))
  t.after(() => rmSync(artRunDir, { recursive: true, force: true }))
  const artMeta = buildRealRunDir(artRunDir)
  const artFieldsServer = await startOpenAiMockServer(t, ({ schema }) =>
    answerRealArticleRequest({ stage: 'record', schema }, 'Atlante'),
  )
  const artReasoningServer = await startOpenAiMockServer(t, ({ schema }) =>
    answerRealArticleRequest({ stage: 'grounding', schema }, 'Atlante'),
  )
  const artSource = {
    id: randomUUID(),
    documentId: randomUUID(),
    projectId,
    sha256: artMeta.sourceSha256,
    name: 'article.pdf',
    generation: artMeta.gen,
    digest: artMeta.digest,
    info: { incompletePages: [] },
    runDir: artRunDir,
    pdf: '',
  }
  const artFieldsTarget = { ...fieldsTarget, id: randomUUID(), baseUrl: artFieldsServer.baseUrl, model: 'art-fields-model' }
  const artReasoningTarget = { ...reasoningTarget, id: randomUUID(), baseUrl: artReasoningServer.baseUrl, model: 'art-reasoning-model' }
  const artJob = q.admit('e2e-dual-article-1', {
    projectId,
    sourceRevisionId: artSource.id,
    schemaRevisionId,
    selectionId: randomUUID(),
    strategy: 'ARTICLE',
    generation: artMeta.gen,
    sourceSha256: artMeta.sourceSha256,
    sourceDigest: artMeta.digest,
    sourceName: 'article.pdf',
    incompletePages: [],
    model: artFieldsTarget.model,
    target: artFieldsTarget,
    reasoningTarget: artReasoningTarget,
    replayKeyVersion: 3,
    schema: {
      recordScope: 'document',
      recordDescription: 'Article',
      schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }],
    },
    options: { strategy: 'article', article: REFERENCE_ARTICLE },
  })
  assert.partialDeepStrictEqual(artJob.inputs.options, { article: { row_blocks: 'auto' } })
  const artClaimed = q.claim()!
  const artObserved: Array<{ role: string; stage: string; model: string }> = []
  const artRun = start(
    q,
    artClaimed,
    artSource,
    async (role) => {
      const effectiveRole = role ?? 'fields'
      const cfg: ModelConfig =
        effectiveRole === 'reasoning'
          ? { providerId: 'openai-compatible', id: 'art-reasoning-model', baseUrl: artReasoningServer.baseUrl, contextTokens: 200_000, maxTokens: 16_384 }
          : { providerId: 'openai-compatible', id: 'art-fields-model', baseUrl: artFieldsServer.baseUrl, contextTokens: 128_000, maxTokens: 8_192 }
      return async (req, signal) => {
        artObserved.push({ role: effectiveRole, stage: req.stage, model: cfg.id })
        return complete(cfg, req, signal)
      }
    },
    spawnRealReader(),
    validator(artSource, q),
  )
  await artRun.finished
  assert.equal(q.get(artJob.id).state, 'complete', `dual-role article failed with error=${q.get(artJob.id).error}`)
  assert.ok(artFieldsServer.hits.length >= 1 && artFieldsServer.hits.every((h) => h.model === 'art-fields-model'))
  assert.ok(artReasoningServer.hits.length >= 1 && artReasoningServer.hits.every((h) => h.model === 'art-reasoning-model'))
  assert.ok(artObserved.some((o) => o.role === 'fields'))
  assert.ok(artObserved.some((o) => o.role === 'reasoning' && o.stage === 'grounding'))
  const artSnap = q.latest(artJob.id)!
  assert.equal(artSnap.snapshot.values.find((v) => v.fieldId === 'f-title')?.modelValue, 'Atlante')
})

test('E2E: Article drains concurrent HTTP windows on pause and resumes without rebilling', async (t) => {
  if (!existsSync(pythonExe)) {
    t.skip(`Parsing service Python venv not found at ${pythonExe}`)
    return
  }
  const runDir = mkdtempSync(join(tmpdir(), 'free-worker-reader-article-'))
  t.after(() => rmSync(runDir, { recursive: true, force: true }))
  const { gen, sourceSha256, digest } = buildMultiPageRunDir(runDir, {
    1: ['Title: Atlante. ' + 'detail '.repeat(625), 'Second observation. ' + 'place '.repeat(715),
      'Third section. ' + 'ground '.repeat(605)],
  }, 'article.pdf')
  const server = await startOpenAiMockServer(t, ({ model, schema, user }) =>
    model === 'fields' ? JSON.stringify({ title: user.includes('Atlante') ? 'Atlante' : null })
      : answerRealArticleRequest({ stage: 'grounding', schema }, 'Atlante'))
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  migrate(db)
  const q = new Queue(db)
  const source = {
    id: randomUUID(), documentId: randomUUID(), projectId: randomUUID(),
    sha256: sourceSha256, name: 'article.pdf', generation: gen, digest, info: { incompletePages: [] }, runDir, pdf: '',
  }
  const target = {
    id: randomUUID(), provider: 'openai-compatible' as const, model: 'fields', baseUrl: server.baseUrl,
    contextTokens: 12000, maxTokens: 1024, credential: 'none' as const,
  }
  const { id } = q.admit('parallel-article', {
    projectId: source.projectId, sourceRevisionId: source.id, schemaRevisionId: randomUUID(), selectionId: randomUUID(),
    strategy: 'ARTICLE', generation: gen, sourceSha256, sourceDigest: digest, sourceName: source.name, incompletePages: [],
    model: target.model, target, reasoningTarget: { ...target, id: randomUUID(), model: 'reasoning' }, replayKeyVersion: 3,
    schema: {
      recordScope: 'document', recordDescription: 'Article',
      schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }],
    },
    options: { strategy: 'article', article: REFERENCE_ARTICLE },
  })
  const requests: string[] = []
  const run = (pause: boolean) => {
    const worker = start(q, q.claim()!, source, async (role) => async (request, signal) => {
      requests.push(request.key)
      const pending = complete({
        providerId: target.provider, id: role!, baseUrl: server.baseUrl,
        contextTokens: target.contextTokens, maxTokens: target.maxTokens,
      }, request, signal)
      if (pause && q.unknown(id).length === 2) {
        q.command(id, 'PAUSE')
        worker.control('PAUSE')
      }
      return pending
    }, spawnRealReader(), validator(source, q))
    return worker.finished
  }

  await run(true)
  assert.equal(q.get(id).state, 'paused', q.get(id).error ?? undefined)
  assert.deepEqual(server.hits.map(hit => hit.model), ['fields', 'fields'])
  assert.deepEqual(q.unknown(id), [])
  assert.equal(Object.keys(q.latest(id)!.answers).length, 2)
  assert.equal(q.latest(id)!.snapshot.coverage.processingComplete, false)
  q.resume(id)
  await run(false)
  assert.equal(q.get(id).state, 'complete', q.get(id).error ?? undefined)
  assert.equal(server.hits.filter(hit => hit.model === 'fields').length, 3)
  assert.ok(server.hits.some(hit => hit.model === 'reasoning'))
  assert.equal(new Set(requests).size, requests.length)
  assert.deepEqual(q.latest(id)!.snapshot.records, [{ title: 'Atlante' }])
  assert.equal(q.latest(id)!.snapshot.coverage.processingComplete, true)
  assert.deepEqual(q.unknown(id), [])
})

test('P4-16 E2E: legacy v2 single-target -> v3 dual-target -> v3 shared-target preserves unchanged role answers across real worker.ts <-> reader.py', async (t) => {
  if (!existsSync(pythonExe)) {
    t.skip(`Parsing service Python venv not found at ${pythonExe}`)
    return
  }

  const dir = mkdtempSync(join(tmpdir(), 'free-worker-reader-v2v3-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const runDir = join(dir, 'run-cat')
  mkdirSync(runDir, { recursive: true })
  const meta = buildMultiPageRunDir(
    runDir,
    {
      1: ['Catalog Edition 1924', 'Entry 1: Alpha artifact'],
      2: ['Entry 2: Beta artifact'],
    },
    'catalog.pdf',
  )

  const serverA = await startOpenAiMockServer(t, ({ schema, user }) =>
    answerCatalogBySchema(
      schema,
      user,
      { 'Entry 1:': 'Alpha A', 'Entry 2:': 'Beta A' },
      'Edition A',
    ),
  )
  const serverB = await startOpenAiMockServer(t, ({ schema, user }) =>
    answerCatalogBySchema(
      schema,
      user,
      { 'Entry 1:': 'Alpha B', 'Entry 2:': 'Beta B' },
      'Edition B',
    ),
  )

  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  migrate(db)
  const q = new Queue(db)
  new Reviews(q)
  const projectId = randomUUID()
  const schemaRevisionId = randomUUID()
  const source = {
    id: randomUUID(),
    documentId: randomUUID(),
    projectId,
    sha256: meta.sourceSha256,
    name: 'catalog.pdf',
    generation: meta.gen,
    digest: meta.digest,
    info: { incompletePages: [] },
    runDir,
    pdf: '',
  }
  const targetA = {
    id: randomUUID(),
    provider: 'openai-compatible' as const,
    model: 'model-a',
    baseUrl: serverA.baseUrl,
    contextTokens: 128_000,
    maxTokens: 8_192,
    credential: 'none' as const,
  }
  const targetB = {
    id: randomUUID(),
    provider: 'openai-compatible' as const,
    model: 'model-b',
    baseUrl: serverB.baseUrl,
    contextTokens: 128_000,
    maxTokens: 8_192,
    credential: 'none' as const,
  }
  const baseInputs = {
    projectId,
    sourceRevisionId: source.id,
    schemaRevisionId,
    strategy: 'CATALOG' as const,
    generation: meta.gen,
    sourceSha256: meta.sourceSha256,
    sourceDigest: meta.digest,
    sourceName: 'catalog.pdf',
    incompletePages: [],
    catalogConcurrency: 1,
    mode: 'single' as const,
    schema: {
      recordScope: 'records' as const,
      recordDescription: 'Catalog artifact entry',
      schemaNodes: [
        { id: 'f-title', name: 'title', type: 'string' as const },
        { id: 'f-edition', name: 'edition', type: 'string' as const, valueSource: 'document' as const },
      ],
    },
    options: {
      strategy: 'catalog',
      unified: {
        defaults: 12,
        input_tokens: 16384,
        output_tokens: 2048,
        overlap: 2,
        candidates: 16,
        headings: false,
        entry_version: 13,
      },
    },
  }

  const cfgA: ModelConfig = {
    providerId: 'openai-compatible',
    id: 'model-a',
    baseUrl: serverA.baseUrl,
    contextTokens: 128_000,
    maxTokens: 8_192,
  }
  const cfgB: ModelConfig = {
    providerId: 'openai-compatible',
    id: 'model-b',
    baseUrl: serverB.baseUrl,
    contextTokens: 128_000,
    maxTokens: 8_192,
  }

  const runSelection = async (
    claimed: ReturnType<Queue['claim']>,
    src: typeof source,
    fieldsCfg: ModelConfig,
    reasoningCfg: ModelConfig,
    onCall?: (role: string, stage: string, handle: ReturnType<typeof start>) => void,
  ) => {
    assert.ok(claimed)
    const observed: Array<{ role: string; stage: string; model: string }> = []
    let handle!: ReturnType<typeof start>
    handle = start(
      q,
      claimed,
      src,
      async (role) => {
        const effectiveRole = role ?? 'fields'
        const cfg = effectiveRole === 'reasoning' ? reasoningCfg : fieldsCfg
        return async (req, signal) => {
          observed.push({ role: effectiveRole, stage: req.stage, model: cfg.id })
          const reply = await complete(cfg, req, signal)
          onCall?.(effectiveRole, req.stage, handle)
          return reply
        }
      },
      spawnRealReader(),
      validator(src, q),
    )
    await handle.finished
    return observed
  }

  // Run 1: Legacy v2 single-target (A / A) populates prior answers under v2 keys.
  const job = q.admit('e2e-v2-to-v3', {
    ...baseInputs,
    selectionId: randomUUID(),
    model: targetA.model,
    target: targetA,
    replayKeyVersion: 2,
  })
  const obs1 = await runSelection(q.claim(), source, cfgA, cfgA)
  assert.equal(q.get(job.id).state, 'complete', `run 1 failed: ${q.get(job.id).error}`)
  assert.ok(obs1.some((o) => o.stage === 'discovery'), 'run 1 must run discovery on A')
  assert.ok(obs1.some((o) => o.stage === 'entry'), 'run 1 must run entry on A')
  const serverAHitsAfterRun1 = serverA.hits.length

  // Run 2: Upgrade via adoptSelection to v3 dual-target switching ONLY fields -> B while keeping reasoning -> A!
  // Verified legacy v2 alias lookup MUST reuse A's discovery answer with ZERO extra hits to serverA!
  const snap1 = q.latest(job.id)!
  const head1 = q.get(job.id)
  const staged2 = q.stageSelection(job.id, head1.controlVersion, {
    ...baseInputs,
    selectionId: randomUUID(),
    model: targetB.model,
    target: targetB,
    reasoningTarget: targetA,
    replayKeyVersion: 3,
  })
  const adopted2 = q.adoptSelection(
    job.id,
    staged2.controlVersion,
    staged2.selectionId,
    snap1.snapshot.values.map((v) => v.id),
  )
  q.durableCommand(job.id, { id: randomUUID(), expectedVersion: adopted2.controlVersion, action: 'resume' })
  const obs2 = await runSelection(q.claim(), source, cfgB, cfgA)
  assert.equal(q.get(job.id).state, 'complete', `run 2 failed: ${q.get(job.id).error}`)
  assert.ok(obs2.some((o) => o.role === 'fields' && o.model === 'model-b'), 'run 2 must run fields on B')
  assert.equal(
    obs2.some((o) => o.role === 'reasoning' || o.stage === 'discovery'),
    false,
    'run 2 MUST reuse legacy v2 reasoning/discovery answer on A!',
  )
  assert.equal(serverA.hits.length, serverAHitsAfterRun1, 'serverA must receive zero extra calls on unchanged reasoning role')

  // Run 3: Pause a v3 dual-target (B / A) job right after 1 fields call completes, then resume as v3 shared-target
  // (B / B, reasoningTarget omitted): unchanged fields answer on B MUST be reused while discovery re-runs on B!
  const src3 = { ...source, id: randomUUID(), documentId: randomUUID() }
  const job3 = q.admit('e2e-v3-dual-to-shared', {
    ...baseInputs,
    sourceRevisionId: src3.id,
    selectionId: randomUUID(),
    model: targetB.model,
    target: targetB,
    reasoningTarget: targetA,
    replayKeyVersion: 3,
  })
  let fieldsCompleted = 0
  let paused3 = false
  await runSelection(q.claim(), src3, cfgB, cfgA, (role, _stage, handle) => {
    if (role === 'fields') {
      fieldsCompleted += 1
      if (fieldsCompleted === 1 && !paused3) {
        paused3 = true
        q.command(job3.id, 'PAUSE')
        handle.control('PAUSE')
      }
    }
  })
  assert.equal(q.get(job3.id).state, 'paused')
  const obs3 = await (async () => {
    const nextInputs = {
      ...q.get(job3.id).inputs,
      selectionId: randomUUID(),
      replayKeyVersion: 3,
    }
    delete nextInputs.reasoningTarget
    q.resume(job3.id, nextInputs, true)
    return runSelection(q.claim(), src3, cfgB, cfgB)
  })()
  assert.equal(q.get(job3.id).state, 'complete', `run 3 failed: ${q.get(job3.id).error}`)
  assert.ok(obs3.some((o) => o.stage === 'discovery' && o.model === 'model-b'), 'run 3 must re-run discovery on B')
  // Only the remaining un-extracted fields calls (1 entry + 1 document = 2, NOT all 3) should run!
  const fieldsCallsRun3 = obs3.filter((o) => o.stage !== 'discovery').length
  assert.equal(fieldsCallsRun3, 2, `run 3 MUST reuse the 1 already-committed v3 fields answer on B (expected 2 remaining, got ${fieldsCallsRun3})`)
})

test('P4R3-12 E2E: selective reprocessing preserves freshly committed post-adoption Fields answer across Reasoning-only target switch while still bypassing pre-adoption excluded answers', async (t) => {
  if (!existsSync(pythonExe) || !existsSync(readerScript)) {
    t.skip('FREE_PYTHON or apps/parsing_service/.venv python not found')
    return
  }

  const root = mkdtempSync(join(tmpdir(), 'free-p4r3-12-e2e-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const sourceDir = join(root, 'source')
  const { gen, sourceSha256, digest } = buildRealRunDir(sourceDir)

  const titleNode = { id: 'f-title', name: 'title', type: 'string' as const, description: 'Document title' }
  const articleSchema = {
    recordScope: 'document' as const,
    recordDescription: 'Article',
    schemaNodes: [titleNode],
  }

  let fieldsVersion = 1
  const serverFields = await startOpenAiMockServer(t, ({ schema }) =>
    answerRealArticleRequest({ stage: 'fields', schema }, fieldsVersion === 1 ? 'Atlante' : 'Atlante v2 Fresh'),
  )
  const serverReasonA = await startOpenAiMockServer(t, ({ schema }) =>
    answerRealArticleRequest({ stage: 'grounding', schema }, 'Atlante'),
  )
  const serverReasonB = await startOpenAiMockServer(t, ({ schema }) =>
    answerRealArticleRequest({ stage: 'grounding', schema }, 'Atlante v2 Fresh'),
  )

  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  migrate(db)
  const q = new Queue(db)
  new Reviews(q)
  const source = {
    id: randomUUID(),
    documentId: randomUUID(),
    projectId: randomUUID(),
    name: 'article.pdf',
    createdAt: new Date().toISOString(),
    pageCount: 1,
    generation: gen,
    sha256: sourceSha256,
    digest,
    info: { incompletePages: [] },
    pdf: '',
    runDir: sourceDir,
  }
  const makeTarget = (url: string, model: string) => ({
    id: randomUUID(),
    provider: 'openai-compatible' as const,
    model,
    baseUrl: url,
    contextTokens: 128_000,
    maxTokens: 4096,
    credential: 'none' as const,
  })
  const targetFields = makeTarget(serverFields.baseUrl, 'fields-model')
  const targetReasonA = makeTarget(serverReasonA.baseUrl, 'reason-a')
  const targetReasonB = makeTarget(serverReasonB.baseUrl, 'reason-b')
  const cfgOf = (tg: ReturnType<typeof makeTarget>): ModelConfig => ({
    providerId: 'openai-compatible',
    id: tg.model,
    baseUrl: tg.baseUrl,
    contextTokens: tg.contextTokens,
    maxTokens: tg.maxTokens,
  })
  const schemaRevisionId = randomUUID()
  const baseInputs = {
    projectId: source.projectId,
    sourceRevisionId: source.id,
    documentId: source.documentId,
    sourceName: source.name,
    sourceSha256,
    sourceDigest: digest,
    generation: gen,
    incompletePages: [],
    schemaRevisionId,
    schema: articleSchema,
    strategy: 'ARTICLE' as const,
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
    catalogConcurrency: 1,
    mode: 'single' as const,
    requestDigest: sha256('p4r3-12-e2e'),
    replayKeyVersion: 3,
  }

  async function runOnce(
    claimed: ReturnType<Queue['claim']>,
    fieldsCfg: ModelConfig,
    reasonCfg: ModelConfig,
    onCallDone?: (role: string, stage: string, handle: ReturnType<typeof start>) => void,
  ) {
    assert.ok(claimed)
    const obs: Array<{ role: string; stage: string; model: string }> = []
    let handle!: ReturnType<typeof start>
    handle = start(
      q,
      claimed,
      source,
      async (callRole) => {
        const effectiveRole = callRole ?? 'fields'
        const cfg = effectiveRole === 'reasoning' ? reasonCfg : fieldsCfg
        return async (req, sig) => {
          obs.push({ role: effectiveRole, stage: req.stage, model: cfg.id })
          const res = await complete(cfg, req, sig)
          onCallDone?.(effectiveRole, req.stage, handle)
          return res
        }
      },
      spawnRealReader(),
      validator(source, q),
    )
    await handle.finished
    return obs
  }

  // Run 1 (v1): Complete initial extraction with Fields + Reason A (grounding).
  const job = q.admit('p4r3-12-article', {
    ...baseInputs,
    selectionId: randomUUID(),
    model: targetFields.model,
    target: targetFields,
    reasoningTarget: targetReasonA,
  })
  const obs1 = await runOnce(q.claim(), cfgOf(targetFields), cfgOf(targetReasonA))
  assert.equal(q.get(job.id).state, 'complete', `Run 1 failed: ${q.get(job.id).error}`)
  assert.ok(obs1.some((o) => o.role === 'fields'), 'Run 1 must invoke fields')
  assert.ok(obs1.some((o) => o.role === 'reasoning'), 'Run 1 must invoke reasoning (grounding)')
  const v1 = q.latest(job.id)!
  const titleVal = v1.snapshot.values.find((v: any) => v.fieldId === 'f-title')
  assert.ok(titleVal)
  const v1Ver = q.get(job.id).version

  // Adopt selective reprocessing of `title` against historicalSnapshot = v1Ver!
  const sel2Id = randomUUID()
  const staged = q.stageSelection(job.id, q.get(job.id).controlVersion, {
    ...q.get(job.id).inputs,
    selectionId: sel2Id,
  })
  const adopted = q.adoptSelection(job.id, staged.controlVersion, sel2Id, [titleVal.id])
  q.durableCommand(job.id, { id: randomUUID(), expectedVersion: adopted.controlVersion, action: 'resume' })

  // Run 2 (v2): Commit ONLY the fresh post-adoption Fields answer for `title`, then PAUSE before Reasoning!
  fieldsVersion = 2
  let pausedAfterFields = false
  const obs2 = await runOnce(q.claim(), cfgOf(targetFields), cfgOf(targetReasonA), (role, _stage, handle) => {
    if (role === 'fields' && !pausedAfterFields) {
      pausedAfterFields = true
      q.command(job.id, 'PAUSE')
      handle.control('PAUSE')
    }
  })
  assert.equal(q.get(job.id).state, 'paused')
  assert.ok(obs2.some((o) => o.role === 'fields'), 'Run 2 must regenerate excluded Fields answer')
  const v2Ver = q.get(job.id).version
  assert.ok(v2Ver > v1Ver, 'Run 2 must have committed post-adoption checkpoint v2 > historicalSnapshot')

  // Resume creating S3 by switching ONLY Reasoning (Reason A -> Reason B), keeping Fields identical!
  const sel3Id = randomUUID()
  const nextInputs = {
    ...q.get(job.id).inputs,
    selectionId: sel3Id,
    reasoningTarget: targetReasonB,
    replayKeyVersion: 3,
  }
  q.resume(job.id, nextInputs, true)
  const postMap = q.allPriorAnswers(job.id, v2Ver, sel3Id, v1Ver)
  assert.ok(Object.keys(postMap).length >= 1, 'post_adoption_answers must hold freshly committed v2 Fields answer')

  // Run 3 (S3): Real worker.ts sends `post_adoption_answers` to real reader.py ->
  // ZERO extra Fields calls (v2 fresh Fields answer reused!), Reasoning runs on Reason B, final title = 'Atlante v2 Fresh'!
  const fieldsHitsBeforeRun3 = serverFields.hits.length
  const obs3 = await runOnce(q.claim(), cfgOf(targetFields), cfgOf(targetReasonB))
  assert.equal(q.get(job.id).state, 'complete', `Run 3 failed: ${q.get(job.id).error}`)
  assert.equal(
    serverFields.hits.length - fieldsHitsBeforeRun3,
    0,
    `P4R3-12: Run 3 MUST reuse freshly committed post-adoption Fields answer (0 Fields re-billed), obs3=${JSON.stringify(obs3)}`,
  )
  assert.ok(obs3.some((o) => o.role === 'reasoning' && o.model === 'reason-b'), 'Run 3 must run Reasoning on Reason B')
  const finalSnap = q.latest(job.id)!
  const finalTitle = finalSnap.snapshot.values.find((v: any) => v.fieldId === 'f-title')
  assert.equal(finalTitle?.modelValue, 'Atlante v2 Fresh')
})

test('P4R4-13 E2E: cleanRestart clears historical adoption metadata and prior checkpoint reuse so a replacement provider re-extracts all records from scratch', async (t) => {
  if (!existsSync(pythonExe)) {
    t.skip(`Python venv not found at ${pythonExe}`)
    return
  }
  const runDir = mkdtempSync(join(tmpdir(), 'free-p4r4-13-e2e-'))
  t.after(() => rmSync(runDir, { recursive: true, force: true }))
  const { gen, sourceSha256, digest } = buildMultiPageRunDir(
    runDir,
    {
      1: ['Catalog Edition 1924', 'Entry 1: Alpha artifact'],
      2: ['Entry 2: Beta artifact'],
    },
    'catalog.pdf',
  )
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  migrate(db)
  const q = new Queue(db)
  new Reviews(q)

  const serverA = await startOpenAiMockServer(t, ({ schema, user }) =>
    answerCatalogBySchema(
      schema,
      user,
      { 'Entry 1:': 'Alpha (Provider A)', 'Entry 2:': 'Beta (Provider A)' },
      'Edition A',
    ),
  )
  const serverB = await startOpenAiMockServer(t, ({ schema, user }) =>
    answerCatalogBySchema(
      schema,
      user,
      { 'Entry 1:': 'Alpha (Provider B)', 'Entry 2:': 'Beta (Provider B)' },
      'Edition B',
    ),
  )

  const projectId = randomUUID()
  const sourceRevisionId = randomUUID()
  const schemaRevisionId = randomUUID()
  const source = {
    id: sourceRevisionId,
    documentId: randomUUID(),
    projectId,
    sha256: sourceSha256,
    name: 'catalog.pdf',
    generation: gen,
    digest,
    info: { incompletePages: [] },
    runDir,
    pdf: '',
  }
  const targetA: Target = {
    id: randomUUID(),
    provider: 'openai-compatible',
    baseUrl: serverA.baseUrl,
    model: 'provider-a-model',
    credential: 'none',
    contextTokens: 128_000,
    maxTokens: 8192,
  }
  const targetB: Target = {
    id: randomUUID(),
    provider: 'openai-compatible',
    baseUrl: serverB.baseUrl,
    model: 'provider-b-model',
    credential: 'none',
    contextTokens: 128_000,
    maxTokens: 8192,
  }
  const cfgOf = (tgt: Target): ModelConfig => ({
    providerId: 'openai-compatible',
    id: tgt.model,
    baseUrl: tgt.baseUrl,
    contextTokens: tgt.contextTokens,
    maxTokens: tgt.maxTokens,
  })

  const runOnce = async (claimed: ReturnType<Queue['claim']>, cfg: ModelConfig) => {
    assert.ok(claimed)
    const handle = start(
      q,
      claimed,
      source,
      async () => async (req, signal) => complete(cfg, req, signal),
      spawnRealReader(),
      validator(source, q),
    )
    await handle.finished
  }

  const catalogSchema = {
    recordScope: 'records' as const,
    recordDescription: 'Items',
    schemaNodes: [
      { id: 'f-title', name: 'title', type: 'string' as const },
      { id: 'f-edition', name: 'edition', type: 'string' as const, valueSource: 'document' as const },
    ],
  }
  const job = q.admit('p4r4-13-catalog', {
    projectId,
    sourceRevisionId,
    schemaRevisionId,
    selectionId: randomUUID(),
    strategy: 'CATALOG',
    mode: 'single',
    generation: gen,
    sourceSha256,
    sourceDigest: digest,
    sourceName: 'catalog.pdf',
    incompletePages: [],
    model: targetA.model,
    target: targetA,
    catalogConcurrency: 1,
    replayKeyVersion: 3,
    schema: catalogSchema,
    options: { strategy: 'catalog', unified: { defaults: 12, entry_version: 13 } },
  })

  // Run 1 (Provider A): completes with Alpha (Provider A) and Beta (Provider A).
  await runOnce(q.claim(), cfgOf(targetA))
  assert.equal(q.get(job.id).state, 'complete', `Run 1 failed: ${q.get(job.id).error}`)
  const v1 = q.latest(job.id)!
  const titlesV1 = v1.snapshot.values.filter((v: any) => v.fieldId === 'f-title')
  assert.equal(titlesV1.length, 2)
  const betaVal = titlesV1.find((v: any) => String(v.modelValue).includes('Beta'))!
  assert.ok(betaVal)

  // Adopt selective reprocessing of ONLY Beta against historicalSnapshot = v1, leaving job paused (as after restore).
  const selSelective = randomUUID()
  const staged = q.stageSelection(job.id, q.get(job.id).controlVersion, {
    ...q.get(job.id).inputs,
    selectionId: selSelective,
  })
  q.adoptSelection(job.id, staged.controlVersion, selSelective, [betaVal.id])
  const adoptedRow = q.selection(job.id, selSelective)!
  assert.equal(adoptedRow.historicalSnapshot, q.get(job.id).version)
  assert.deepEqual(adoptedRow.reprocessValueIds, [betaVal.id])

  // Switch to completely different Provider B with cleanRestart: true ("Switch to the current connection and restart extraction")!
  const selClean = randomUUID()
  q.resume(
    job.id,
    {
      ...q.get(job.id).inputs,
      selectionId: selClean,
      target: targetB,
      model: targetB.model,
      replayKeyVersion: 3,
      cleanRestart: true,
      cleanRestartAfterVersion: q.get(job.id).version,
    },
    true,
    { cleanRestart: true },
  )
  const cleanRow = q.selection(job.id, selClean)!
  assert.equal(cleanRow.historicalSnapshot, null, 'P4R4-13: cleanRestart MUST clear historicalSnapshot')
  assert.deepEqual(cleanRow.reprocessValueIds, [], 'P4R4-13: cleanRestart MUST clear reprocessValueIds')

  // Run 2 (Provider B): MUST NOT retain Alpha from Provider A — BOTH records come from Provider B!
  await runOnce(q.claim(), cfgOf(targetB))
  assert.equal(q.get(job.id).state, 'complete', `Run 2 failed: ${q.get(job.id).error}`)
  assert.ok(serverB.hits.length >= 2, 'Provider B must run discovery and entry calls from scratch')
  const finalSnap = q.latest(job.id)!
  const finalTitles = finalSnap.snapshot.values
    .filter((v: any) => v.fieldId === 'f-title')
    .map((v: any) => String(v.modelValue))
    .sort()
  assert.deepEqual(
    finalTitles,
    ['Alpha (Provider B)', 'Beta (Provider B)'],
    `P4R4-13: cleanRestart MUST NOT retain Provider A results (got ${JSON.stringify(finalTitles)})`,
  )
})

test('P4R5-10 & P4R5-11 E2E: cleanRestart Catalog discovery reused across Fields-only switch (0 re-billed Reasoning calls) and sparse historical Article Fields reused across Reasoning-only switch (0 re-billed Fields calls)', async (t) => {
  if (!existsSync(pythonExe)) {
    t.skip(`Parsing service Python venv not found at ${pythonExe}`)
    return
  }

  // --- Part 1 (P4R5-10): Catalog cleanRestart onto B_fields/B_reasoning -> pause after discovery -> switch ONLY Fields B -> C (dropping cleanRestart) -> 0 re-billed Reasoning discovery calls! ---
  const serverA = await startOpenAiMockServer(t, ({ schema, user }) =>
    answerCatalogBySchema(
      schema,
      user,
      { 'Entry 1:': 'Alpha (A)', 'Entry 2:': 'Beta (A)' },
      'Ed A',
    ),
  )
  const serverBFields = await startOpenAiMockServer(t, ({ schema, user }) =>
    answerCatalogBySchema(
      schema,
      user,
      { 'Entry 1:': 'Alpha (B)', 'Entry 2:': 'Beta (B)' },
      'Ed B',
    ),
  )
  const serverBReasoning = await startOpenAiMockServer(t, ({ schema, user }) =>
    answerCatalogBySchema(
      schema,
      user,
      { 'Entry 1:': 'Alpha (B)', 'Entry 2:': 'Beta (B)' },
      'Ed B',
    ),
  )
  const serverCFields = await startOpenAiMockServer(t, ({ schema, user }) =>
    answerCatalogBySchema(
      schema,
      user,
      { 'Entry 1:': 'Alpha (C)', 'Entry 2:': 'Beta (C)' },
      'Ed C',
    ),
  )

  const runDirCat = mkdtempSync(join(tmpdir(), 'free-p4r5-10-e2e-'))
  t.after(() => rmSync(runDirCat, { recursive: true, force: true }))
  const catDoc = buildMultiPageRunDir(
    runDirCat,
    {
      1: ['Catalog Edition 1924', 'Entry 1: Alpha'],
      2: ['Entry 2: Beta'],
    },
    'catalog-p4r5-10.pdf',
  )

  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  migrate(db)
  const q = new Queue(db)
  new Reviews(q)

  const projectId = randomUUID()
  const catSourceId = randomUUID()
  const catSchemaId = randomUUID()
  const catSource = {
    id: catSourceId,
    documentId: randomUUID(),
    projectId,
    sha256: catDoc.sourceSha256,
    name: 'catalog-p4r5-10.pdf',
    generation: catDoc.gen,
    digest: catDoc.digest,
    info: { incompletePages: [] },
    runDir: runDirCat,
    pdf: '',
  }
  const makeTarget = (baseUrl: string, model: string): Target => ({
    id: randomUUID(),
    provider: 'openai-compatible',
    baseUrl,
    model,
    credential: 'none',
    contextTokens: 128_000,
    maxTokens: 8192,
  })
  const tgtA = makeTarget(serverA.baseUrl, 'model-a')
  const tgtBFields = makeTarget(serverBFields.baseUrl, 'model-b-fields')
  const tgtBReasoning = makeTarget(serverBReasoning.baseUrl, 'model-b-reasoning')
  const tgtCFields = makeTarget(serverCFields.baseUrl, 'model-c-fields')
  const cfgOf = (tgt: Target): ModelConfig => ({
    providerId: 'openai-compatible',
    id: tgt.model,
    baseUrl: tgt.baseUrl,
    contextTokens: tgt.contextTokens,
    maxTokens: tgt.maxTokens,
  })
  const catSchema = {
    recordScope: 'records' as const,
    recordDescription: 'Entries',
    schemaNodes: [
      { id: 'f-title', name: 'title', type: 'string' as const },
      { id: 'f-edition', name: 'edition', type: 'string' as const, valueSource: 'document' as const },
    ],
  }
  const catJob = q.admit('p4r5-10-cat', {
    projectId,
    sourceRevisionId: catSourceId,
    schemaRevisionId: catSchemaId,
    selectionId: randomUUID(),
    strategy: 'CATALOG',
    mode: 'single',
    generation: catDoc.gen,
    sourceSha256: catDoc.sourceSha256,
    sourceDigest: catDoc.digest,
    sourceName: 'catalog-p4r5-10.pdf',
    incompletePages: [],
    model: tgtA.model,
    target: tgtA,
    catalogConcurrency: 1,
    replayKeyVersion: 3,
    schema: catSchema,
    options: { strategy: 'catalog', unified: { defaults: 12, entry_version: 13 } },
  })

  // Step 1: Complete on Provider A
  const runA = start(
    q,
    q.claim()!,
    catSource,
    async () => async (req, signal) => complete(cfgOf(tgtA), req, signal),
    spawnRealReader(),
    validator(catSource, q),
  )
  await runA.finished
  assert.equal(q.get(catJob.id).state, 'complete')
  const verAfterA = q.get(catJob.id).version

  // Step 2: Transition to paused via selective adoption (as after restore), then clean restart onto B_fields / B_reasoning;
  // pause right when the 1st Fields call starts (AFTER B_reasoning discovery has committed a checkpoint!)
  const selPausedA = randomUUID()
  const stagedA = q.stageSelection(catJob.id, q.get(catJob.id).controlVersion, {
    ...q.get(catJob.id).inputs,
    selectionId: selPausedA,
  })
  const firstValA = q.latest(catJob.id)!.snapshot.values[0] as { id: string }
  q.adoptSelection(catJob.id, stagedA.controlVersion, selPausedA, [firstValA.id])
  assert.equal(q.get(catJob.id).state, 'paused')
  const selCleanB = randomUUID()
  q.resume(
    catJob.id,
    {
      ...q.get(catJob.id).inputs,
      selectionId: selCleanB,
      target: tgtBFields,
      reasoningTarget: tgtBReasoning,
      model: tgtBFields.model,
      replayKeyVersion: 3,
      cleanRestart: true,
      cleanRestartAfterVersion: verAfterA,
    },
    true,
    { cleanRestart: true },
  )
  let pausedDuringB = false
  const runB = start(
    q,
    q.claim()!,
    catSource,
    async (role) => {
      const activeCfg = role === 'reasoning' ? cfgOf(tgtBReasoning) : cfgOf(tgtBFields)
      return async (req, signal) => {
        if (role !== 'reasoning' && !pausedDuringB) {
          pausedDuringB = true
          q.command(catJob.id, 'PAUSE')
        }
        return complete(activeCfg, req, signal)
      }
    },
    spawnRealReader(),
    validator(catSource, q),
  )
  await runB.finished
  assert.equal(q.get(catJob.id).state, 'paused', `Expected pause after B discovery, got state=${q.get(catJob.id).state} error=${q.get(catJob.id).error}`)
  const reasoningHitsAfterB = serverBReasoning.hits.length
  assert.ok(reasoningHitsAfterB >= 1, 'B_reasoning must have executed discovery before pause')
  assert.ok(q.get(catJob.id).version > verAfterA, 'B must have committed a discovery checkpoint before pause')

  // Step 3: Change inputs switching ONLY Fields B -> C (drops cleanRestart, preserves cleanRestartAfterVersion!)
  const headPausedB = q.get(catJob.id)
  const inputsWithoutCleanFlag = { ...headPausedB.inputs }
  delete inputsWithoutCleanFlag.cleanRestart
  const selSwitchC = randomUUID()
  const stagedC = q.stageSelection(catJob.id, headPausedB.controlVersion, {
    ...inputsWithoutCleanFlag,
    selectionId: selSwitchC,
    target: tgtCFields,
    reasoningTarget: tgtBReasoning,
    model: tgtCFields.model,
    replayKeyVersion: 3,
    cleanRestartAfterVersion: verAfterA,
  })
  const snapB = q.latest(catJob.id)!
  const bValueIds = snapB.snapshot.values.map((v: any) => v.id)
  const adoptedC = q.adoptSelection(catJob.id, stagedC.controlVersion, selSwitchC, bValueIds)
  q.durableCommand(catJob.id, { id: randomUUID(), expectedVersion: adoptedC.controlVersion, action: 'resume' })
  const runC = start(
    q,
    q.claim()!,
    catSource,
    async (role) => {
      const activeCfg = role === 'reasoning' ? cfgOf(tgtBReasoning) : cfgOf(tgtCFields)
      return async (req, signal) => complete(activeCfg, req, signal)
    },
    spawnRealReader(),
    validator(catSource, q),
  )
  await runC.finished
  assert.equal(q.get(catJob.id).state, 'complete', `Run C failed: ${q.get(catJob.id).error}`)
  assert.equal(
    serverBReasoning.hits.length,
    reasoningHitsAfterB,
    'P4R5-10 E2E: switching ONLY Fields after cleanRestart MUST reuse B_reasoning discovery (0 re-billed Reasoning calls)!',
  )
  assert.ok(serverCFields.hits.length >= 2, 'C_fields must execute fresh entry/document calls')
  const finalTitlesC = q
    .latest(catJob.id)!
    .snapshot.values.filter((v: any) => v.fieldId === 'f-title')
    .map((v: any) => String(v.modelValue))
    .sort()
  assert.deepEqual(finalTitlesC, ['Alpha (C)', 'Beta (C)'], 'P4R5-10 E2E: final titles must come from C_fields (never Provider A)')

  // --- Part 2 (P4R5-11): Sparse historical Article selection -> Reasoning-only switch via buildValidatedOptions -> 0 re-billed Fields calls! ---
  const runDirArt = mkdtempSync(join(tmpdir(), 'free-p4r5-11-e2e-'))
  t.after(() => rmSync(runDirArt, { recursive: true, force: true }))
  const artDoc = buildRealRunDir(runDirArt)
  const artSourceId = randomUUID()
  const artSchemaId = randomUUID()
  const artSource = {
    id: artSourceId,
    documentId: randomUUID(),
    projectId,
    sha256: artDoc.sourceSha256,
    name: 'article-p4r5-11.pdf',
    generation: artDoc.gen,
    digest: artDoc.digest,
    info: { incompletePages: [] },
    runDir: runDirArt,
    pdf: '',
  }
  const artFieldsCalls: string[] = []
  const artReason1Calls: string[] = []
  const artReason2Calls: string[] = []
  const histArtFields = {
    grounding_overflow: 'windows' as const,
    reading: 'source_spans' as const,
    document_overflow: 'batches' as const,
  }
  const histArtOpts = {
    strategy: 'article',
    article: histArtFields,
  }
  const artFieldsTarget = makeTarget('http://127.0.0.1:1/v1', 'art-fields-model')
  const artReason1Target = makeTarget('http://127.0.0.1:2/v1', 'art-reason-v1')
  const artReason2Target = makeTarget('http://127.0.0.1:3/v1', 'art-reason-v2')
  const artJob = q.admit('p4r5-11-art', {
    projectId,
    sourceRevisionId: artSourceId,
    schemaRevisionId: artSchemaId,
    selectionId: randomUUID(),
    strategy: 'ARTICLE',
    mode: 'single',
    generation: artDoc.gen,
    sourceSha256: artDoc.sourceSha256,
    sourceDigest: artDoc.digest,
    sourceName: 'article-p4r5-11.pdf',
    incompletePages: [],
    model: artFieldsTarget.model,
    target: artFieldsTarget,
    reasoningTarget: artReason1Target,
    replayKeyVersion: 3,
    schema: {
      recordScope: 'document' as const,
      recordDescription: 'Article',
      schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' as const }],
    },
    options: histArtOpts,
  })
  let pausedBeforeReason1 = false
  const runArt1 = start(
    q,
    q.claim()!,
    artSource,
    async (role) => async (req) => {
      if (role === 'reasoning') {
        artReason1Calls.push(req.stage)
        if (!pausedBeforeReason1) {
          pausedBeforeReason1 = true
          q.command(artJob.id, 'PAUSE')
        }
      } else {
        artFieldsCalls.push(req.stage)
      }
      return { text: answerRealArticleRequest(req, 'Atlante'), inputTokens: 60, outputTokens: 16 }
    },
    spawnRealReader(),
    validator(artSource, q),
  )
  await runArt1.finished
  assert.equal(
    q.get(artJob.id).state === 'paused' || q.get(artJob.id).state === 'complete',
    true,
    `Art run 1 failed: state=${q.get(artJob.id).state} error=${q.get(artJob.id).error}`,
  )
  const fieldsCallsAfterArt1 = artFieldsCalls.length
  assert.ok(fieldsCallsAfterArt1 >= 1, 'Art run 1 must execute at least one Fields call')

  // Compute staged options through the REAL buildValidatedOptions() for a Reasoning-only switch!
  const nextArtOpts = buildValidatedOptions(
    'ARTICLE',
    q.get(artJob.id).inputs.options,
    { article: histArtFields },
    null,
    { contextTokens: 128_000, maxTokens: 8192 },
  )
  assert.deepEqual(
    nextArtOpts,
    histArtOpts,
    'P4R5-11 E2E: buildValidatedOptions MUST preserve sparse historical Article options verbatim',
  )
  const headArt1 = q.get(artJob.id)
  const selArt2 = randomUUID()
  const stagedArt2 = q.stageSelection(artJob.id, headArt1.controlVersion, {
    ...headArt1.inputs,
    selectionId: selArt2,
    reasoningTarget: artReason2Target,
    options: nextArtOpts,
  })
  // Reasoning-only Change Inputs (without selecting Fields values for reprocessing): reuses committed Fields answer!
  const adoptedArt2 = q.adoptSelection(artJob.id, stagedArt2.controlVersion, selArt2, [])
  q.durableCommand(artJob.id, { id: randomUUID(), expectedVersion: adoptedArt2.controlVersion, action: 'resume' })
  const runArt2 = start(
    q,
    q.claim()!,
    artSource,
    async (role) => async (req) => {
      if (role === 'reasoning') artReason2Calls.push(req.stage)
      else artFieldsCalls.push(req.stage)
      return { text: answerRealArticleRequest(req, 'Atlante'), inputTokens: 60, outputTokens: 16 }
    },
    spawnRealReader(),
    validator(artSource, q),
  )
  await runArt2.finished
  assert.equal(q.get(artJob.id).state, 'complete', `Art run 2 failed: ${q.get(artJob.id).error}`)
  assert.equal(
    artFieldsCalls.length,
    fieldsCallsAfterArt1,
    `P4R5-11 E2E: Reasoning-only switch on sparse historical Article MUST incur 0 re-billed Fields calls (before=${fieldsCallsAfterArt1}, after=${artFieldsCalls.length}, reason1=${JSON.stringify(artReason1Calls)}, reason2=${JSON.stringify(artReason2Calls)})`,
  )
})
