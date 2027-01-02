import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { DBOSClient } from '@dbos-inc/dbos-sdk'
import { ensureKeiRole } from 'db/kei-role'
import { Client } from 'pg'
import { ageFile } from '../test/support/garbage.js'
import type { GarbageSummary } from '../api/_garbage_workflow.js'

const directory = resolve(import.meta.dirname, '../../parsing_service')
const python = resolve(directory, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')

/** A real text PDF; neither its canonical representation nor extraction artifact is mocked. */
export function cataloguePdf(): Buffer {
  // The heading is not a record: discovery must neither start one there nor end the records before Valley.
  return textPdf([['Site catalogue', '1. Hill: pottery dated 1801.', '2. Valley: flint dated 1802.']])
}



export function textPdf(pages: string[][], layout: {fontSize?:number;lineHeight?:number} = {}): Buffer {
  const font = 3
  const pageObjects: string[] = []
  const kids: string[] = []
  for (const [index, texts] of pages.entries()) {
    const stream = texts.map((text, line) => `BT /F1 ${layout.fontSize??16} Tf 72 ${680 - line * (layout.lineHeight??180)} Td (${text}) Tj ET\n`).join('')
    const page = 4 + index * 2
    kids.push(`${page} 0 R`)
    pageObjects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${page + 1} 0 R >>`,
      `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`,
    )
  }
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${kids.join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ...pageObjects,
  ]
  let content = '%PDF-1.4\n'
  const offsets = [0]
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(content))
    content += `${index + 1} 0 obj\n${object}\nendobj\n`
  }
  const start = Buffer.byteLength(content)
  content += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`
  content += offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
  content += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`
  return Buffer.from(content)
}

/** How an Article call opens its system prompt: `stages.DOCUMENT` in the Parsing Service's `kei_exp/kie/extract`. */
const DOCUMENT_INSTRUCTION = 'The document is the one object to extract:'

/** Only the model boundary is scripted. Responses are derived from the real parser text in each prompt.
 *  `unansweredClaimValue`: the verifier leaves the claim whose value is this text unanswered, so the Parsing Service
 *  records it as not completed (`missing_claim`). */
type ScriptedModelOptions = {
  discoveryTokensPerRecord?: number
  unansweredClaimValue?: string
  articleReading?: (prompt: string) => Record<string, unknown>
  articleGrounding?: (prompt: string) => Record<string, string>
}

type ContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }
type ModelMessage = { role: string; content: string | ContentPart[] }
const messageText = ({ content }: ModelMessage) => typeof content === 'string' ? content :
  content.map(part => part.type === 'text' ? part.text : '').join('\n')

async function modelServer(options: ScriptedModelOptions = {}) {
  let calls = 0
  const requests: unknown[] = []
  let holdNext = false
  let holdPattern: RegExp | null = null
  let releaseHeld: (() => void) | null = null
  let held: Promise<void> | null = null
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== 'POST' || !['/v1/chat/completions', '/tokenize'].includes(request.url ?? ''))
        throw new Error(`Unexpected model request: ${request.method} ${request.url}`)
      let bytes = ''
      for await (const chunk of request) bytes += chunk
      const body = JSON.parse(bytes)
      // A verified count stands in for vLLM's /tokenize, and every completion reports the same count, as a
      // real server does: the recipe path refuses an endpoint whose counts it cannot verify.
      // A test that holds a later discovery window needs its short fixture to span several windows.
      const messages = body.messages as ModelMessage[]
      const user = messages.at(-1)!
      const prompt = messageText(user)
      const system = messages.filter(message => message.role === 'system').map(messageText).join('\n')
      const discoveryCost = options.discoveryTokensPerRecord && system.startsWith('You find where records begin')
        ? (prompt.match(/^\[L\d+[^\]]*\] \d+\. /gm)?.length ?? 0) * options.discoveryTokensPerRecord : 0
      const counted = discoveryCost + messages.reduce((total, message) =>
        total + messageText(message).split(/\s+/).filter(Boolean).length, 0) + 7
      if (request.url === '/tokenize') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ count: counted, max_model_len: 16384 }))
        return
      }
      // Keep image bytes out of request snapshots, including when a test fails.
      requests.push({ ...body, messages: messages.map(message => ({ ...message, content: messageText(message) })) })
      if (holdNext || holdPattern?.test(prompt)) {
        holdNext = false
        holdPattern = null
        held = new Promise<void>((resolve) => { releaseHeld = resolve })
        await held
        held = null
        releaseHeld = null
      }
      const properties = body.response_format.json_schema.schema.properties
      const source = system.startsWith('You extract structured data from one record')
        ? prompt.split('### RECORD\n')[1]?.split('\n### END RECORD')[0] ?? '' : prompt
      const records = [...source.matchAll(/(?:Hill|Valley|Ridge|Lake):\s*(?:pottery|flint) dated \d{4}/g)].map(match => {
        const [site, finds, year] = match[0].split(/:\s*| dated /)
        return { site, finds, year: Number(year) }
      })
      const pointer = (value: string) => {
        const line = source.split('\n').find((row: string) => /^\[?@\d+\b/.test(row) && row.includes(value))
        const address = line?.match(/^\[?(@\d+)\b/)?.[1]
        if (!address) throw new Error(`Fixture value lacks an offered address: ${value}`)
        return `${address}|${value}`
      }
      let answer: unknown
      if (properties.data && properties.refs) {
        if (!Array.isArray(user.content) || !user.content.some(part =>
          part.type === 'image_url' && /^data:image\/(?:jpeg|png);base64,.+/.test(part.image_url.url)))
          throw new Error('The PDF reader must receive a rendered page.')
        const key = properties.data.properties.records ? 'records' : 'sites'
        let page = 0
        const lines = prompt.split('\n').flatMap(text => {
          const header = text.match(/^--- PAGE (\d+) /)
          if (header) page = Number(header[1])
          const label = text.match(/^\[L(\d+)\] /)
          return label ? [{ page, line: Number(label[1]), text }] : []
        })
        const refs = records.flatMap((record, index) => {
          const match = lines.find(({ text }) => text.includes(record.site))
          if (!match?.page) throw new Error('Fixture entry is missing its page or line label.')
          return Object.keys(record).map(field => [`${key}[${index}].${field}`, match.page, match.line, match.line])
        })
        answer = { data: { [key]: records }, refs, more: false, cursor: null }
      } else if (system.startsWith('You find where records begin')) {
        // Unified discovery uses line labels and printed record identifiers.
        const lines = [...prompt.matchAll(/^\[(L\d+)(?: heading| table row)?\] (.*)$/gm)]
        const places = lines.flatMap(([, label, text]) => {
          const starts = [...text!.matchAll(/(?<!\S)(\d+\.)(?=\s)/g)]
          return starts.map(start => [label, 'record', start[1], ...(start.index ? [text!.slice(start.index, start.index + 12)] : [])])
        })
        if (places.length !== 2) throw new Error(`Unified discovery did not receive both parsed entries: ${prompt}`)
        answer = { places, begins_inside_record: false, ends_inside_record: false }
      } else if (system.startsWith('You list the records printed inside')) {
        answer = { children: [] }
      } else if (system.startsWith('You extract structured data from one record')) {
        if (records.length !== 1) throw new Error(`Unified fields received ${records.length} records: ${prompt}`)
        const record = records[0]!
        answer = Object.fromEntries(Object.keys(properties).map(name => [name,
          name in record ? (system.includes('whose reply has only a quote property') && name !== 'year'
            ? { quote: pointer(String(record[name as keyof typeof record])) }
            : { value: record[name as keyof typeof record], quote: String(record[name as keyof typeof record]) }) : null]))
      } else if (system.startsWith('You check values extracted')) {
        answer = Object.fromEntries(Object.keys(properties).map(name => [name, 'supported']))
      } else if (system.startsWith(DOCUMENT_INSTRUCTION)) {
        // Article: the whole source is one object, so every entry it states belongs in that object's array.
        if (options.articleReading) answer = options.articleReading(prompt)
        else {
          if (!('sites' in properties)) throw new Error(`Article call without the document's sites array: ${JSON.stringify(properties)}`)
          if (records.length !== 2) throw new Error(`Article call did not receive both entries: ${prompt}`)
          answer = { sites: system.includes('Verbatim fields:') ? records.map(record => ({
            site: pointer(record.site!), finds: pointer(record.finds!), year: record.year,
          })) : records }
        }
      } else if (Object.keys(properties).every(key => /^[CG]\d+$/.test(key))) {
        if (options.articleGrounding) {
          answer = options.articleGrounding(prompt)
        } else {
          const claims = [...prompt.matchAll(/^(C\d+) \([^\n]*\): ([^\n]+)$/gm)]
          const evidence = [...prompt.matchAll(/^(E\d+): ([^\n]+)$/gm)]
          const heading = evidence.find(([, , text]) => text.includes('Site catalogue'))?.[1]
          // Article asks each list item's attribution context once (G keys); a claim (C keys) answers with its label.
          answer = Object.fromEntries([
            ...Object.keys(properties).filter(key => key.startsWith('G')).map(group => [group, heading ? [heading] : []]),
            ...claims.filter(([, , value]) => value !== options.unansweredClaimValue).map(([, claim, value]) =>
              [claim, evidence.find(([, , text]) => text.includes(value))?.[1] ?? 'NONE'])])
        }
      } else throw new Error(`Unexpected model template: ${JSON.stringify(properties)}`)
      calls++
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: JSON.stringify(answer) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: counted, completion_tokens: 30 },
      }))
    } catch (error) {
      response.writeHead(500, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: String(error) }))
    }
  })
  await new Promise<void>((resolveListening, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolveListening)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Model fixture did not bind a TCP port.')
  return {
    url: `http://127.0.0.1:${address.port}/v1/chat/completions`,
    count: () => calls,
    requests: () => structuredClone(requests),
    holdNextExtraction: () => { holdNext = true },
    /** Holds the next extraction request whose prompt matches, instead of the next one. */
    holdExtractionMatching: (pattern: RegExp) => { holdPattern = pattern },
    extractionHeld: () => held !== null,
    releaseExtraction: () => { releaseHeld?.(); holdNext = false; holdPattern = null },
    close: () => { releaseHeld?.(); return new Promise<void>((resolveClosed, reject) =>
      server.close(error => error ? reject(error) : resolveClosed())) },
  }
}

type Process = { child: ChildProcess; exited: Promise<number | null> }

export async function startRealService(logFile: string,
  options: ScriptedModelOptions & { holdConversion?: boolean } = {}) {
  const url = process.env.FREE_PLAYWRIGHT_SERVICE_URL
  if (!url) throw new Error('Run this test with playwright.service.config.ts.')
  const address = new URL(url)
  if (address.hostname !== '127.0.0.1' || address.protocol !== 'http:' || !address.port)
    throw new Error('The test service must listen on an explicit loopback port.')
  // Refuse a pre-existing listener before admitting anything; this test owns the service it restarts.
  const lease = createServer()
  await new Promise<void>((resolveListening, reject) => {
    lease.once('error', reject)
    lease.listen(Number(address.port), address.hostname, resolveListening)
  })
  await new Promise<void>((resolveClosed, reject) => lease.close(error => error ? reject(error) : resolveClosed()))
  const database = new URL(process.env.DATABASE_URL ?? '')
  if (database.hostname !== '127.0.0.1' || database.pathname !== '/free_test_real_service' ||
      database.username !== 'free_e2e' || database.port !== process.env.FREE_PLAYWRIGHT_POSTGRES_PORT)
    throw new Error('The real-service test requires its own Playwright database.')
  // libpq may otherwise inherit PGHOSTADDR even when a URL supplies its host.
  database.searchParams.set('hostaddr', '127.0.0.1')
  const realUrl = process.env.FREE_REAL_EXTRACT_URL
  const realModel = process.env.FREE_REAL_EXTRACT_MODEL
  if (Boolean(realUrl) !== Boolean(realModel))
    throw new Error('Provide both FREE_REAL_EXTRACT_URL and FREE_REAL_EXTRACT_MODEL, or neither.')
  const fixture = realUrl ? null : await modelServer(options)
  const runs = await mkdtemp(join(tmpdir(), 'free-real-service-'))
  const conversionBarrier = options.holdConversion ? join(runs, '.conversion-hold') : null
  if (conversionBarrier) await mkdir(conversionBarrier)
  const inbox = process.env.FREE_PLAYWRIGHT_SOURCE_INBOX
  if (!inbox) throw new Error('Playwright must provide the shared source inbox.')
  await mkdir(inbox, { recursive: true })
  const password = randomBytes(24).toString('hex')
  const owner = new Client({ connectionString: database.href })
  await owner.connect()
  try { await ensureKeiRole(owner, { password }) } finally { await owner.end() }
  const keiDatabase = new URL(database)
  keiDatabase.username = 'kei'
  keiDatabase.password = password
  const keiClient = await DBOSClient.create({ systemDatabaseUrl: database.href,
    systemDatabaseSchemaName: 'kei_dbos', applicationName: 'kei' })
  const studioClient = await DBOSClient.create({ systemDatabaseUrl: database.href,
    systemDatabaseSchemaName: 'dbos', applicationName: 'studio' })
  const log = createWriteStream(logFile)
  const env: NodeJS.ProcessEnv & { KEI_EXTRACT_MODEL: string } = {
    ...process.env,
    KEI_RUNS: runs,
    KEI_SOURCE_INBOX: inbox,
    KEI_SLOT: 'free-service-e2e',
    // Only explicit transcription tests need the remote OCR server. Ordinary imports use local OCR.
    KEI_VLLM_URL: (realUrl && process.env.FREE_REAL_OCR_URL) || 'http://127.0.0.1:1/v1/chat/completions',
    KEI_EXTRACT_URL: realUrl ?? fixture!.url,
    KEI_EXTRACT_MODEL: realModel ?? 'deterministic-source-reader',
    // A real server generates slowly; its run may name a longer per-request timeout.
    KEI_EXTRACT_TIMEOUT: (realUrl && process.env.FREE_REAL_EXTRACT_TIMEOUT) || '180',
    // One instruct server serves every role unless a real run names its fields server explicitly, as the deployment
    // does; a KEI_NUEXTRACT_URL exported in the shell must never route fields away.
    KEI_NUEXTRACT_URL: (realUrl && process.env.FREE_REAL_NUEXTRACT_URL) || '',
    ...(realUrl && process.env.FREE_REAL_NUEXTRACT_MODEL ? { KEI_NUEXTRACT_MODEL: process.env.FREE_REAL_NUEXTRACT_MODEL } : {}),
    KEI_GLIFORMER_URL: (realUrl && process.env.FREE_REAL_GLIFORMER_URL) || '',
    CUDA_VISIBLE_DEVICES: '',
    HF_HUB_DISABLE_TELEMETRY: '1',
  }
  if (realUrl) {
    if (process.env.FREE_REAL_OCR_MODEL) env.KEI_OCR_MODEL = process.env.FREE_REAL_OCR_MODEL
    if (process.env.FREE_REAL_OCR_REVISION) env.KEI_OCR_REVISION = process.env.FREE_REAL_OCR_REVISION
    for (const key of ['KEI_CATALOG_CHUNKS', 'KEI_MAX_INFLIGHT_TOKENS', 'KEI_MAX_ENDPOINT_INFLIGHT', 'KEI_OCR_PREFETCH'] as const) {
      if (process.env[key] !== undefined) env[key] = process.env[key]
    }
  } else {
    delete env.KEI_OCR_MODEL
    delete env.KEI_OCR_REVISION
    delete env.KEI_CATALOG_CHUNKS
    delete env.KEI_MAX_INFLIGHT_TOKENS
    delete env.KEI_MAX_ENDPOINT_INFLIGHT
    delete env.KEI_OCR_PREFETCH
  }
  delete env.DATABASE_URL
  delete env.FREE_KEI_QUEUE_DATABASE_URL
  delete env.KEI_DATABASE_URL
  delete env.KEI_SYSTEM_DATABASE_URL
  const workerArgs = conversionBarrier
    ? [resolve(import.meta.dirname, 'holdConversionWorker.py'), 'worker', '--slot', 'free-service-e2e']
    : ['-m', 'kei_exp.workflows.cli', 'worker', '--slot', 'free-service-e2e']
  function start(args: string[], workerEnv = false): Process {
    const child = spawn(python, args, { cwd: directory,
      env: workerEnv ? { ...env, KEI_SYSTEM_DATABASE_URL: keiDatabase.href,
        ...(conversionBarrier ? { FREE_REAL_SERVICE_CONVERSION_HOLD: conversionBarrier } : {}) } : env,
      stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout!.pipe(log, { end: false })
    child.stderr!.pipe(log, { end: false })
    const exited = new Promise<number | null>((resolveExit, reject) => {
      child.once('error', reject)
      child.once('exit', resolveExit)
    })
    // A failure remains observable through `exited` while avoiding an unhandled rejection before readiness.
    void exited.catch(() => undefined)
    return { child, exited }
  }
  async function stop(process: Process | undefined) {
    if (!process || process.child.exitCode !== null || process.child.signalCode !== null) return
    process.child.kill('SIGTERM')
    const timeout = setTimeout(() => process.child.kill('SIGKILL'), 10_000)
    try { await process.exited } finally { clearTimeout(timeout) }
  }
  let api: Process | undefined
  let worker: Process | undefined
  const servingMarker = 'kei worker kei-free-service-e2e serving'
  const servingCount = async () => (await readFile(logFile, 'utf8').catch(() => '')).split(servingMarker).length - 1
  async function boot() {
    const previousServing = await servingCount()
    worker = start(workerArgs, true)
    api = start(['-m', 'uvicorn', 'kei_exp.api:app', '--host', '127.0.0.1', '--port', new URL(url!).port])
    const deadline = Date.now() + 120_000
    while (Date.now() < deadline) {
      if (api.child.exitCode !== null || api.child.signalCode !== null || worker.child.exitCode !== null || worker.child.signalCode !== null)
        throw new Error(`Real Parsing Service exited; see ${logFile}.`)
      try {
        const response = await fetch(`${url}/api/models`, { signal: AbortSignal.timeout(1000) })
        if (response.ok && await servingCount() > previousServing) return
      } catch { /* The owned API has not started listening yet. */ }
      await delay(200)
    }
    throw new Error(`Real Parsing Service did not start; see ${logFile}.`)
  }
  async function close() {
    await Promise.all([stop(api), stop(worker)])
    fixture?.releaseExtraction()
    await fixture?.close()
    await keiClient.destroy()
    await studioClient.destroy()
    log.end()
    await rm(runs, { recursive: true, force: true })
  }
  try {
    await boot()
  } catch (error) {
    await close()
    throw error
  }
  return {
    url,
    runs,
    model: env.KEI_EXTRACT_MODEL,
    modelCalls: () => fixture?.count() ?? null,
    modelRequests: () => fixture?.requests() ?? [],
    holdNextExtraction: () => fixture?.holdNextExtraction(),
    holdExtractionMatching: (pattern: RegExp) => fixture?.holdExtractionMatching(pattern),
    extractionHeld: () => fixture?.extractionHeld() ?? false,
    releaseExtraction: () => fixture?.releaseExtraction(),
    conversionHeld: async () => conversionBarrier !== null &&
      await readFile(join(conversionBarrier, 'entered'), 'utf8').then(() => true, () => false),
    releaseConversion: async () => {
      if (conversionBarrier) await writeFile(join(conversionBarrier, 'release'), '')
    },
    holdNextConversion: async () => {
      if (!conversionBarrier) throw new Error('The conversion barrier was not enabled.')
      await rm(join(conversionBarrier, 'entered'), { force: true })
      await rm(join(conversionBarrier, 'release'), { force: true })
    },
    keiWorkflows: (prefix: string, projectContextId?: string) => keiClient.listWorkflows({
      workflow_id_prefix: prefix, ...(projectContextId ? { attributes: { projectContextId } } : {}),
      loadInput: true, loadOutput: true,
    }),
    studioWorkflows: (prefix: string) => studioClient.listWorkflows({
      workflow_id_prefix: prefix, loadInput: false, loadOutput: true,
    }),
    collectGarbage: async (): Promise<GarbageSummary> =>
      (await studioClient.triggerSchedule('collectGarbage')).getResult() as Promise<GarbageSummary>,
    reconcileDurable: async () => (await studioClient.triggerSchedule('reconcileDurableExtractions')).getResult(),
    ageRun: (runId: string, byMs: number) => ageFile(join(runs, runId), byMs),
    runExists: async (runId: string) => stat(join(runs, runId)).then(() => true, () => false),
    orphanPayloadRows: async (schema: 'dbos' | 'kei_dbos') => {
      // `database` was checked above as this harness's disposable free_test_real_service database.
      const client = new Client({ connectionString: database.href })
      await client.connect()
      try {
        const { rows: tables } = await client.query<{ table_name: string }>(
          `SELECT table_name FROM information_schema.columns
            WHERE table_schema = $1 AND column_name = 'workflow_uuid' AND table_name <> 'workflow_status'`, [schema])
        let orphans = 0
        for (const { table_name } of tables) {
          const table = table_name.replaceAll('"', '""')
          const { rows } = await client.query<{ count: string }>(
            `SELECT count(*) FROM "${schema}"."${table}" t
              WHERE NOT EXISTS (SELECT 1 FROM "${schema}".workflow_status s WHERE s.workflow_uuid = t.workflow_uuid)`)
          orphans += Number(rows[0]!.count)
        }
        return orphans
      } finally { await client.end() }
    },
    async restart() { await Promise.all([stop(api), stop(worker)]); await boot() },
    async killWorker() { const running = worker; if (!running) throw new Error('Worker is not running.')
      running.child.kill('SIGKILL'); await running.exited
      const previousServing = await servingCount()
      worker = start(workerArgs, true)
      const deadline = Date.now() + 120_000
      while (Date.now() < deadline) {
        if (worker.child.exitCode !== null || worker.child.signalCode !== null)
          throw new Error(`Replacement worker exited; see ${logFile}.`)
        if (await servingCount() > previousServing) return
        await delay(200)
      }
      throw new Error(`Replacement worker did not resume; see ${logFile}.`)
    },
    close,
  }
}
