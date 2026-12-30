import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID, createHash } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, readFileSync, renameSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { durableValueSchema } from 'extraction/durable-contract'
import { isRecord, schemaPathNames } from 'extraction/schema'
import { Queue, canonicalJson, partition, place } from '../src/queue.ts'
import { Library, projectSourceInfo, tables as libraryV6, verify } from '../src/library.ts'
import { batchTables } from '../src/batch.ts'
import { Reviews } from '../src/reviews.ts'
import { tables as projectChatV4 } from '../src/project-chat.ts'
import {
  legacyAdviceV2,
  legacyJobSourceIndex,
  legacyConnectionsV6,
  legacyLibraryV1,
  legacyLibraryV5,
  legacyQueueV4,
  legacyReviewsV4,
  migrate,
  preferencesDdl,
} from '../src/archive.ts'
import { legacyValueDigest } from '../src/durable-helpers.ts'

export const hash = (v) => createHash('sha256').update(v).digest('hex')
export const definition = {
  recordScope: 'document',
  recordDescription: 'Article',
  schemaNodes: [{ id: 'one', type: 'string', name: 'title' }],
}

export function makeParse(db, action, incompletePages: number[] = []) {
  return async (input, run, ocr) => {
    assert.equal(db.isTransaction, false)
    const bytes = readFileSync(input)
    const result = join(run, 'result')
    const generation = randomUUID(),
      pages = {},
      hashes = {}
    mkdirSync(join(result, 'pages'), { recursive: true })
    for (let page = 1; page <= 12; page++) {
      const complete = !incompletePages.includes(page)
      const body = JSON.stringify({
        generation,
        page,
        complete,
        markdown: `${ocr ? 'OCR' : 'Text'} · ${page}`,
        segments: [{ text: (ocr ? 'OCR' : 'Text') + ' · ' + page, html: null, label: 'Text',
          status: 'ok', crop: null, bbox_pt: [1, 2, 200, 30], extent: 'block' }],
        size_pt: [300, 500],
        units: [],
      })
      writeFileSync(join(result, 'pages', page + '.json'), body)
      hashes[page] = hash(body)
      pages[page] = { sha256: hashes[page], complete }
    }
    const digest = hash(
      '{"pages":{' +
        Object.keys(hashes)
          .sort()
          .map((k) => JSON.stringify(k) + ':' + JSON.stringify(hashes[k]))
          .join(',') +
        '}}',
    )
    const manifest = {
      result_version: 5,
      generation,
      digest,
      source_name: 'test.pdf',
      status: incompletePages.length ? 'incomplete' : 'success',
      incomplete: incompletePages.length ? 'Unread pages' : null,
      page_count: 12,
      pages,
      recipe: { source_sha256: hash(bytes), transcriber: 'native' },
    }
    await action?.(manifest, result, input)
    writeFileSync(join(result, 'result.json'), JSON.stringify(manifest))
    return {
      generation,
      digest,
      incompletePages,
      layout: { model: 'layout', device: 'cpu' },
      ocr: ocr ? { model: 'granite', device: 'cpu' } : null,
    }
  }
}

export function fixture(t, action) {
  const dir = mkdtempSync(join(tmpdir(), 'free-archive-')),
    root = join(dir, 'private')
  mkdirSync(root)
  const db = new DatabaseSync(join(root, 'archive.sqlite'))
  migrate(db)
  const q = new Queue(db)
  const file = join(dir, 'Catalog à.pdf'),
    pdf = Buffer.from('%PDF-1.6\nartificial bytes\n%%EOF')
  writeFileSync(file, pdf)
  const parse = makeParse(db, action)
  const lib = new Library(q, root, parse)
  t.after(() => {
    if (db.isOpen) db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { db, q, lib, root, parse, file, pdf }
}

class LegacyV4Queue {
  readonly db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.db = db
    db.exec('PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;')
    this.write(() => db.exec(legacyQueueV4))
  }
  write<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }
  admit(request: string, inputs: Record<string, unknown>, priority = 1) {
    const body = canonicalJson(inputs)
    const fp = hash(body)
    return this.write(() => {
      const id = randomUUID()
      this.db
        .prepare(
          "INSERT INTO job(id,request,fingerprint,source,project,selection,priority,state,intent) VALUES(?,?,?,?,?,?,?,'queued','RUN')",
        )
        .run(id, request, fp, inputs.sourceRevisionId, inputs.projectId, inputs.selectionId, priority)
      this.db.prepare('INSERT INTO selection VALUES(?,?,?)').run(id, inputs.selectionId, body)
      return this.get(id)
    })
  }
  get(id: string) {
    const row = this.db
      .prepare(
        'SELECT j.id,j.state,j.intent,j.attempt,j.epoch,j.version,s.inputs FROM job j JOIN selection s ON s.job=j.id AND s.id=j.selection WHERE j.id=?',
      )
      .get(id)
    if (!row) throw Error('Unknown extraction')
    return { ...row, inputs: JSON.parse(String(row.inputs)) }
  }
  claim() {
    return this.write(() => {
      const next = this.db
        .prepare(
          "UPDATE job SET epoch=epoch+1,attempt=?,state='running' WHERE id=(SELECT id FROM job WHERE state='queued' AND intent='RUN' ORDER BY priority,rowid LIMIT 1) AND state='queued' AND intent='RUN' RETURNING id",
        )
        .get(randomUUID())
      return next && this.get(String(next.id))
    })
  }
  latest(id: string, version = this.get(id).version) {
    if (!version) return undefined
    const row = this.db.prepare('SELECT header,digest,format FROM checkpoint WHERE job=? AND version=?').get(id, version)
    if (!row || row.format !== 1) throw Error('Missing or incompatible checkpoint')
    const packet = JSON.parse(String(row.header))
    const parts = this.db.prepare('SELECT path,body FROM part WHERE job=? AND first<=? AND (until IS NULL OR until>?)')
    for (const part of parts.iterate(id, version, version)) {
      place(packet, JSON.parse(String(part.path)), JSON.parse(String(part.body)))
    }
    return packet
  }
  publish(job: ReturnType<LegacyV4Queue['get']>, seq: number, packet: any, final = false) {
    const { header, digest, parts } = partition(packet)
    const live = new Map(
      this.db
        .prepare('SELECT path,body FROM part WHERE job=? AND until IS NULL')
        .all(job.id)
        .map((row) => [String(row.path), { body: String(row.body) }]),
    )
    return this.write(() => {
      const next = Number(job.version) + 1
      this.db
        .prepare('INSERT INTO checkpoint(job,version,selection,attempt,seq,digest,header) VALUES(?,?,?,?,?,?,?)')
        .run(job.id, next, job.inputs.selectionId, job.attempt, seq, digest, header)
      const close = this.db.prepare('UPDATE part SET until=? WHERE job=? AND path=? AND until IS NULL')
      const open = this.db.prepare('INSERT INTO part(job,path,first,body) VALUES(?,?,?,?)')
      for (const [key, { body }] of live) if (parts.get(key)?.body !== body) close.run(next, job.id, key)
      for (const [key, { body }] of parts) if (live.get(key)?.body !== body) open.run(job.id, key, next, body)
      this.db.prepare('UPDATE job SET version=?,state=? WHERE id=?').run(next, final ? 'complete' : 'running', job.id)
      return { version: next, duplicate: false, intent: job.intent }
    })
  }
  command(id: string, intent: 'PAUSE' | 'STOP') {
    this.write(() => {
      this.db
        .prepare(
          "UPDATE job SET intent=?,state=CASE WHEN state='running' THEN state WHEN ?='STOP' THEN 'stopped' ELSE 'paused' END WHERE id=? AND state NOT IN ('complete','stopped') AND intent<>'STOP'",
        )
        .run(intent, intent, id)
    })
  }
  finish(job: ReturnType<LegacyV4Queue['get']>, error?: string) {
    this.write(() => {
      const head = this.get(job.id)
      const state = head.intent === 'STOP' ? 'stopped' : head.intent === 'PAUSE' ? 'paused' : 'failed'
      this.db
        .prepare('UPDATE job SET state=?,attempt=NULL,error=? WHERE id=?')
        .run(state, error ?? (state === 'failed' ? 'unexpected_exit' : null), job.id)
    })
  }
}

class LegacyV4Reviews {
  private readonly q: LegacyV4Queue
  constructor(q: LegacyV4Queue) {
    this.q = q
    q.write(() => q.db.exec(legacyReviewsV4))
  }
  decide(job: string, version: number, expectedRevision: number, valueId: string, input: any) {
    const head = this.q.get(job)
    const raw = this.q.latest(job, version)?.snapshot.values ?? []
    const value = durableValueSchema.array().parse(raw).find((v) => v.id === valueId)
    if (!value) throw Error('Unknown value')
    const decision = structuredClone(input)
    const relative = decision.path ? decision.path.slice(value.path.length) : []
    if (decision.action === 'APPROVED' && value.disagreement && decision.choices) {
      let resolved = structuredClone(value.modelValue)
      for (const entry of value.disagreement) {
        const choice = decision.choices.find((c: any) => JSON.stringify(c.path) === JSON.stringify(entry.path))
        const names = schemaPathNames(value.node, entry.path)
        if (choice && names) {
          if (!names.length) resolved = choice.value
          else {
            const parent = names.slice(0, -1).reduce<unknown>((obj, n) => (isRecord(obj) ? obj[n] : undefined), resolved)
            if (isRecord(parent)) parent[names.at(-1)!] = choice.value
          }
        }
      }
      decision.value = resolved
    }
    const identity = legacyValueDigest(value)
    this.q.write(() => {
      this.q.db
        .prepare('INSERT INTO correction VALUES(?,?,?,?,?,?,?,?)')
        .run(
          head.inputs.projectId,
          expectedRevision + 1,
          job,
          version,
          valueId,
          JSON.stringify(relative),
          identity,
          JSON.stringify(decision),
        )
    })
  }
  finalize(job: string, version: number, expectedRevision: number) {
    this.q.write(() => {
      this.q.db.prepare('INSERT OR IGNORE INTO finalization VALUES(?,?,?)').run(job, version, expectedRevision)
    })
  }
  read(job: string, version = this.q.get(job).version) {
    const raw = this.q.latest(job, version)?.snapshot.values ?? []
    const values = durableValueSchema.array().parse(raw)
    const rows = this.q.db
      .prepare(
        'SELECT valueId,slot,max(revision) AS revision,digest,decision FROM correction WHERE job=? AND version<=? GROUP BY valueId,slot ORDER BY revision',
      )
      .all(job, version)
    let remaining = 0
    for (const value of values) {
      if (value.processing !== 'saved') continue
      const id = legacyValueDigest(value)
      const matching = rows.filter((r) => String(r.valueId) === value.id && String(r.digest) === id)
      const hasWhole = matching.some((r) => String(r.slot) === '[]' && JSON.parse(String(r.decision)).action !== 'PENDING')
      const cellCount = matching.filter((r) => String(r.slot) !== '[]' && JSON.parse(String(r.decision)).action !== 'PENDING').length
      if (!hasWhole && cellCount === 0) remaining++
    }
    return { version, values, remaining }
  }
}

export function restorePreV11Index(db) {
  db.exec('DROP INDEX job_source;' + legacyJobSourceIndex)
}

export function legacyFixture(t, version = 0, action) {
  const dir = mkdtempSync(join(tmpdir(), 'free-legacy-')),
    root = join(dir, 'private')
  for (const sub of ['', 'pdfs', 'runs', 'staging']) mkdirSync(join(root, sub), { recursive: true })
  const db = new DatabaseSync(join(root, 'archive.sqlite'))
  const q = version >= 5 ? new Queue(db) : new LegacyV4Queue(db)
  q.write(() => {
    if (version >= 5) restorePreV11Index(db)
    if (version === 6) {
      db.exec(libraryV6 + projectChatV4 + preferencesDdl + batchTables)
    } else if (version === 4 || version === 5) {
      db.exec(legacyLibraryV5 + projectChatV4 + preferencesDdl)
    } else {
      db.exec(legacyLibraryV1)
      if (version >= 2) db.exec(legacyAdviceV2)
      if (version >= 3) db.exec(preferencesDdl)
    }
    db.exec('PRAGMA user_version=' + version)
  })
  const file = join(dir, 'Catalog à.pdf'),
    pdf = Buffer.from('%PDF-1.6\nartificial bytes\n%%EOF')
  writeFileSync(file, pdf)
  const parse = makeParse(db, action)

  const createProject = (name) => {
    const id = randomUUID()
    q.write(() => {
      if (version === 6) {
        db.prepare('INSERT INTO project(id,name,createdAt) VALUES(?,?,?)').run(id, name.trim(), new Date().toISOString())
      } else {
        db.prepare('INSERT INTO project VALUES(?,?)').run(id, name.trim())
      }
    })
    return { id, name: name.trim() }
  }

  const importPDF = async (projectId, path, ocr = false) => {
    const bytes = readFileSync(path)
    const sha256 = hash(bytes)
    const id = randomUUID()
    const documentId = randomUUID()
    const stage = join(root, 'staging', id)
    const copy = join(stage, 'source.pdf')
    const run = join(stage, 'run')
    mkdirSync(run, { recursive: true })
    writeFileSync(copy, bytes)
    const rawInfo = await parse(copy, run, ocr)
    const info = projectSourceInfo(rawInfo)
    const manifest = verify({ pdf: copy, runDir: run, generation: info.generation, digest: info.digest, sha256, info }, true)
    const destPdf = join(root, 'pdfs', sha256 + '.pdf')
    const runDir = join(root, 'runs', id)
    if (!existsSync(destPdf)) renameSync(copy, destPdf)
    renameSync(run, runDir)
    rmSync(stage, { recursive: true, force: true })
    const name = basename(path)
    q.write(() => {
      if (version === 6) {
        db.prepare('INSERT INTO document(id,projectId,name,sha256,createdAt,pageCount) VALUES(?,?,?,?,?,?)').run(
          documentId,
          projectId,
          name,
          sha256,
          new Date().toISOString(),
          12,
        )
      } else {
        db.prepare('INSERT INTO document VALUES(?,?,?,?)').run(documentId, projectId, name, sha256)
      }
      db.prepare('INSERT INTO source_revision(id,documentId,generation,digest,manifest,info) VALUES(?,?,?,?,?,?)')
        .run(id, documentId, info.generation, info.digest, manifest, JSON.stringify(info))
    })
    return { id, documentId, projectId, sha256, name, generation: info.generation, digest: info.digest, info, pdf: destPdf, runDir }
  }

  const saveLegacySchema = (projectId, def, approved = 0) => {
    const id = randomUUID()
    if (version >= 4) {
      const now = new Date().toISOString()
      q.write(() => {
        const existing = db.prepare('SELECT id FROM extraction_schema WHERE projectId=? ORDER BY ordinal DESC LIMIT 1').get(projectId)
        const schemaId = existing ? String(existing.id) : randomUUID()
        if (!existing) {
          db.prepare('INSERT INTO extraction_schema(id,projectId,name,createdAt) VALUES(?,?,?,?)')
            .run(schemaId, projectId, 'Extraction Template', now)
        }
        const nextNum = Number(
          db.prepare('SELECT coalesce(max(revisionNumber),0)+1 AS n FROM schema_revision WHERE extractionSchemaId=?').get(schemaId).n,
        )
        db.prepare(
          `INSERT INTO schema_revision(id,projectId,extractionSchemaId,revisionNumber,origin,summary,createdAt,sourceCoverage,definition,approved,stabilisedAt)
           VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(id, projectId, schemaId, nextNum, 'researcher-edit', `v${version} template revision`, now, null, JSON.stringify(def), approved ? 1 : 0, approved ? now : null)
      })
    } else {
      q.write(() =>
        db.prepare('INSERT INTO schema_revision(id,projectId,definition,approved) VALUES(?,?,?,?)')
          .run(id, projectId, JSON.stringify(def), approved ? 1 : 0),
      )
    }
    return { id, projectId, definition: def, approved: !!approved }
  }

  const insertLegacyAdvice = (projectId, body) => {
    const id = randomUUID()
    q.write(() =>
      db.prepare('INSERT INTO advice(id,projectId,body) VALUES(?,?,?)')
        .run(id, projectId, JSON.stringify(body)),
    )
    return id
  }

  const setLegacyPreference = (key, value) => {
    q.write(() =>
      db.prepare('INSERT OR REPLACE INTO preference(key,value) VALUES(?,?)')
        .run(key, JSON.stringify(value)),
    )
  }

  const reviews = () => (version >= 5 ? new Reviews(q as Queue) : new LegacyV4Reviews(q as LegacyV4Queue))

  const addLegacyConnection = (spec: {
    id?: string
    provider: 'codex' | 'codex-cli' | 'openai' | 'openai-compatible'
    model: string
    baseUrl?: string
    contextTokens?: number
    maxTokens?: number
    credential?: 'none' | 'session' | 'remembered'
    state?: 'pending' | 'active' | 'revoked' | 'forgotten'
  }) => {
    const target = {
      id: spec.id ?? randomUUID(),
      provider: spec.provider,
      model: spec.model,
      baseUrl:
        spec.baseUrl ??
        (spec.provider === 'codex' || spec.provider === 'codex-cli'
          ? 'codex://local'
          : spec.provider === 'openai'
            ? 'https://api.openai.com/v1'
            : 'http://127.0.0.1:8000/v1'),
      contextTokens: spec.contextTokens ?? 128_000,
      maxTokens: spec.maxTokens ?? 16_384,
      credential: spec.credential ?? 'none',
    }
    q.write(() => {
      db.exec(legacyConnectionsV6)
      db.prepare('INSERT INTO connection VALUES(?,?,?,?)').run(hash(root), target.id, JSON.stringify(target), spec.state ?? 'active')
    })
    return target
  }

  const assignLegacyRole = (role: 'chat' | 'schema' | 'extract', connectionId: string) => {
    q.write(() => {
      db.exec(legacyConnectionsV6)
      db.prepare('INSERT OR REPLACE INTO assignment VALUES(?,?,?)').run(hash(root), role, connectionId)
    })
  }

  t.after(() => {
    if (db.isOpen) db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  return {
    db,
    q,
    root,
    parse,
    file,
    pdf,
    createProject,
    importPDF,
    saveLegacySchema,
    insertLegacyAdvice,
    setLegacyPreference,
    reviews,
    addLegacyConnection,
    assignLegacyRole,
  }
}
