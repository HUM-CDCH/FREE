import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'

export type Inputs = {
  projectId: string
  sourceRevisionId: string
  schemaRevisionId: string
  selectionId: string
  strategy: string
  generation: string
  model: string
  [key: string]: unknown
}
export type Job = {
  id: string
  inputs: Inputs
  state: 'queued' | 'running' | 'interrupted' | 'paused' | 'stopped' | 'complete' | 'failed'
  attempt: string | null
  epoch: number
  version: number
  intent: 'RUN' | 'PAUSE' | 'STOP'
}
type Value = { id: string; selectionId: string; [key: string]: unknown }
export type Packet = {
  snapshot: {
    values: Value[]
    records: unknown[]
    coverage: { processingComplete: boolean; openWriteErrors?: unknown[]; pendingListRanges?: unknown[]; [key: string]: unknown }
    [key: string]: unknown
  }
  answers: Record<string, { text: string; inputTokens: number; outputTokens: number; finish?: 'length' }>
}
type Hook = (point: 'admit' | 'snapshot' | 'commit') => void

export const schema = `
CREATE TABLE IF NOT EXISTS job(
  id TEXT PRIMARY KEY, request TEXT UNIQUE NOT NULL, fingerprint TEXT NOT NULL,
  source TEXT NOT NULL, project TEXT NOT NULL, selection TEXT NOT NULL, priority INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('queued','running','interrupted','paused','stopped','complete','failed')),
  intent TEXT NOT NULL CHECK(intent IN ('RUN','PAUSE','STOP')),
  attempt TEXT, epoch INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 0, error TEXT,
  FOREIGN KEY(id,selection) REFERENCES selection(job,id) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS unfinished ON job(source) WHERE state NOT IN ('complete','stopped');
CREATE TABLE IF NOT EXISTS selection(
  job TEXT REFERENCES job(id) ON DELETE CASCADE, id TEXT, inputs TEXT NOT NULL CHECK(json_valid(inputs)),
  PRIMARY KEY(job,id)
) STRICT;
CREATE TABLE IF NOT EXISTS checkpoint(
  job TEXT, version INTEGER, selection TEXT NOT NULL, attempt TEXT NOT NULL, seq INTEGER NOT NULL,
  digest TEXT NOT NULL, header TEXT NOT NULL, format INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(job,version), UNIQUE(job,attempt,seq),
  FOREIGN KEY(job,selection) REFERENCES selection(job,id) ON DELETE CASCADE
) STRICT;
CREATE TABLE IF NOT EXISTS part(
  job TEXT, path TEXT, first INTEGER, until INTEGER, body TEXT NOT NULL,
  PRIMARY KEY(job,path,first), FOREIGN KEY(job,first) REFERENCES checkpoint(job,version) ON DELETE CASCADE
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS current_part ON part(job,path) WHERE until IS NULL;
CREATE TABLE IF NOT EXISTS call(
  job TEXT REFERENCES job(id) ON DELETE CASCADE, id TEXT, attempt TEXT NOT NULL, answered INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(job,id)
) STRICT;
`

function sorted(value: object) {
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, (value as Record<string, unknown>)[key]]))
}

function json(value: unknown): string {
  return JSON.stringify(value, (_key, v) =>
    v && typeof v === 'object' && !Array.isArray(v) ? sorted(v) : v,
  )
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex')

export const fingerprint = (value: unknown) => hash(json(value))

export type Part = { body: string; value: unknown }
export { json as canonicalJson, partition, place }

// The digest covers the canonical JSON of the entire packet, including on replay.
// Assemble its outer containers from their encoded children without encoding each value twice.
function render(group: object, encode: (key: string, value: unknown) => string) {
  if (Array.isArray(group)) return '[' + Array.from(group, (v, i) => encode(String(i), v ?? null)).join(',') + ']'
  const fields = []
  for (const [key, value] of Object.entries(sorted(group))) {
    const body = encode(key, value)
    if (body !== undefined) fields.push(JSON.stringify(key) + ':' + body)
  }
  return '{' + fields.join(',') + '}'
}

// Keep an interval per value (including its Evidence), record, link and coverage entry.
function partition(packet: Packet, previous?: Map<string, Part>) {
  const parts = new Map<string, Part>()
  function split(group: object, path: string[]) {
    const header: Record<string, unknown> = Object.create(null)
    const body = render(group, (field, value) => {
      header[field] = value
      if (!value || typeof value !== 'object') return json(value)
      const next = [...path, field]
      if ((!path.length && field === 'snapshot') || (path.length === 1 && field === 'coverage')) {
        const child = split(value, next)
        header[field] = child.header
        return child.body
      }
      header[field] = Array.isArray(value) ? [] : {}
      const prefix = JSON.stringify(next).slice(0, -1) + ','
      return render(value, (key, entry) => {
        const address = prefix + JSON.stringify(key) + ']'
        let part = previous?.get(address)
        if (!part || !isDeepStrictEqual(part.value, entry)) {
          const body = json(entry)
          part = { body, value: JSON.parse(body) } // Never retain caller-owned objects.
        }
        parts.set(address, part)
        return part.body
      })
    })
    return { body, header }
  }
  const { body, header } = split(packet, [])
  return { header: json(header), digest: hash(body), parts }
}

function place(group: Record<string, unknown>, path: string[], value: unknown, limit = Infinity) {
  for (let i = 0; i < path.length - 1; i++) {
    if (!Object.hasOwn(group, path[i])) throw Error('Invalid checkpoint path')
    group = group[path[i]] as Record<string, unknown>
  }
  const key = path[path.length - 1]
  if (Array.isArray(group) && Number(key) >= limit) throw Error('Invalid checkpoint index')
  Object.defineProperty(group, key, { value, enumerable: true, configurable: true, writable: true })
}

// Check every revision, decoding each interval once. Reuse the writer's canonical encoding.
export function verifyCheckpoints(db: DatabaseSync) {
  const history = db.prepare('SELECT job,version,header,digest FROM checkpoint ORDER BY job,version')
  const added = db.prepare('SELECT path,body,until FROM part WHERE job=? AND first=?')
  const active = new Map<string, Part & { path: string[]; until: unknown }>()
  for (const row of history.iterate()) {
    if (row.version === 1) active.clear()
    for (const [key, part] of active) if (part.until === row.version) active.delete(key)
    for (const part of added.iterate(row.job, row.version)) {
      const key = String(part.path), path = JSON.parse(key)
      const body = String(part.body), value = JSON.parse(body)
      if (active.has(key) || !Array.isArray(path) || !path.length || path.some(k => typeof k !== 'string') ||
          JSON.stringify(path) !== key || json(value) !== body) throw Error('Invalid checkpoint part')
      active.set(key, { path, body, value, until: part.until })
    }
    const packet = JSON.parse(String(row.header))
    for (const part of active.values()) place(packet, part.path, part.value, active.size)
    const { digest, header, parts } = partition(packet, active)
    if (digest !== row.digest || header !== row.header || parts.size !== active.size) throw Error('Checkpoint digest mismatch')
  }
}

function validate(job: Job, packet: Packet, final: boolean) {
  const { values, records, coverage } = packet.snapshot
  if (coverage.processingComplete !== final || !Array.isArray(records) || !packet.answers || Array.isArray(packet.answers) || typeof packet.answers !== 'object')
    throw Error('Invalid snapshot')
  if (coverage.sourceGeneration !== undefined && coverage.sourceGeneration !== job.inputs.generation)
    throw Error('Source generation mismatch')
  if (final && (coverage.incomplete || coverage.openWriteErrors?.length || coverage.pendingListRanges?.length ||
      (job.inputs.strategy.toUpperCase() === 'ARTICLE' && records.length !== 1)))
    throw Error('Premature completion')
  if (coverage.finalizedAttempt !== undefined && (!final || json(coverage.finalizedAttempt) !== json({
    attemptId: job.attempt, selectionId: job.inputs.selectionId, generation: job.epoch, complete: true,
  }))) throw Error('Invalid finalization proof')
  const retired = new Set((coverage.retiredRecordIds ?? []) as string[])
  const ids = new Set<string>()
  for (const value of values) {
    if (!value.id || ids.has(value.id) || retired.has(value.recordId as string)) throw Error('Invalid value identity')
    ids.add(value.id)
    if (value.selectionId === job.inputs.selectionId && value.schemaRevisionId !== undefined &&
        value.schemaRevisionId !== job.inputs.schemaRevisionId) throw Error('Wrong Schema Revision')
  }
}

// When the researcher explicitly changes inputs, a retained record’s
// position and its Evidence paths may move together, its producing selection cannot.
function checkRetained(value: Value, old: Value | undefined, previous: Packet['snapshot']) {
  if (!old || old.selectionId !== value.selectionId) throw Error('Foreign selection')
  if (Array.isArray(old.path) && old.path[0] === 'records' && Array.isArray(value.path)) {
    old.path[1] = value.path[1]
    if (Array.isArray(old.evidence)) for (const link of old.evidence) {
      if (link.producer?.path?.[0] === 'records') link.producer.path[1] = value.path[1]
    }
  }
  if (Array.isArray(old.lineage) && !old.lineage.length && previous.snapshotIdentity &&
      json(value.lineage) === json([`${previous.snapshotIdentity}:${old.id}`])) old.lineage = value.lineage
  if (json(old) !== json(value)) throw Error('Historical value changed')
}

export class Queue {
  readonly db: DatabaseSync
  private readonly hook?: Hook
  #previous?: { id: string; version: number; stamp: unknown; parts: Map<string, Part> }

  constructor(db: DatabaseSync, hook?: Hook) {
    this.db = db
    this.hook = hook
    db.exec('PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;')
    this.write(() => db.exec(schema))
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

  admit(request: string, inputs: Inputs, priority = 1): Job {
    const body = json(inputs), fingerprint = hash(body)
    return this.write(() => {
      const admitted = this.db.prepare('SELECT id,fingerprint FROM job WHERE request=?').get(request)
      if (admitted) {
        if (admitted.fingerprint !== fingerprint) throw Error('Request conflict')
        return this.get(String(admitted.id))
      }
      const id = randomUUID()
      this.db.prepare(`INSERT INTO job(id,request,fingerprint,source,project,selection,priority,state,intent)
        VALUES(?,?,?,?,?,?,?,'queued','RUN')`)
        .run(id, request, fingerprint, inputs.sourceRevisionId, inputs.projectId, inputs.selectionId, priority)
      this.db.prepare('INSERT INTO selection VALUES(?,?,?)').run(id, inputs.selectionId, body)
      this.hook?.('admit')
      return this.get(id)
    })
  }

  get(id: string): Job {
    const row = this.db.prepare(`SELECT j.id,j.state,j.intent,j.attempt,j.epoch,j.version,s.inputs
      FROM job j JOIN selection s ON s.job=j.id AND s.id=j.selection WHERE j.id=?`).get(id)
    if (!row) throw Error('Unknown extraction')
    return { ...row, inputs: JSON.parse(String(row.inputs)) } as Job
  }

  claim(): Job | undefined {
    return this.write(() => {
      const next = this.db.prepare(`UPDATE job SET epoch=epoch+1,attempt=?,state='running'
        WHERE id=(SELECT id FROM job WHERE state='queued' AND intent='RUN' ORDER BY priority,rowid LIMIT 1)
        AND state='queued' AND intent='RUN' RETURNING id`).get(randomUUID())
      return next && this.get(String(next.id))
    })
  }

  latest(id: string, version = this.get(id).version): Packet | undefined {
    if (!version) return undefined
    const row = this.db.prepare('SELECT header,digest,format FROM checkpoint WHERE job=? AND version=?').get(id, version)
    if (!row || row.format !== 1) throw Error('Missing or incompatible checkpoint')
    const packet = JSON.parse(String(row.header))
    const parts = this.db.prepare(`SELECT path,body FROM part WHERE job=? AND first<=? AND (until IS NULL OR until>?)`)
    for (const part of parts.iterate(id, version, version))
      place(packet, JSON.parse(String(part.path)), JSON.parse(String(part.body)))
    if (hash(json(packet)) !== row.digest) throw Error('Checkpoint digest mismatch')
    return packet
  }

  selectionAt(id: string, version: number): string {
    const row = this.db.prepare('SELECT selection FROM checkpoint WHERE job=? AND version=?').get(id, version)
    if (!row) throw Error('Unknown snapshot')
    return String(row.selection)
  }

  private active(job: Job, allowReplay = false) {
    const head = this.get(job.id)
    if (!job.attempt || head.attempt !== job.attempt || head.epoch !== job.epoch ||
        (head.state !== 'running' && !(allowReplay && head.state === 'complete')) ||
        json(head.inputs) !== json(job.inputs)) throw Error('Stale attempt')
    return head
  }

  publish(job: Job, seq: number, packet: Packet, final = false, answered: readonly string[] = []) {
    validate(job, packet, final)
    const retained = packet.snapshot.values.filter(value => value.selectionId !== job.inputs.selectionId)
    if (retained.length) {
      const previous = this.latest(job.id, job.version)?.snapshot
      if (!previous) throw Error('Foreign selection')
      const existing = new Map(previous.values.map(value => [value.id, value]))
      for (const value of retained) checkRetained(value, existing.get(value.id), previous)
    }
    const cache = this.#previous?.id === job.id ? this.#previous : undefined
    const { header, digest, parts } = partition(packet, cache?.parts)
    // Only skip reading current intervals when neither this handle nor another writer changed SQLite.
    const stamp = this.db.prepare("SELECT total_changes() || ':' || data_version AS stamp FROM pragma_data_version")
    const live = cache && cache.version === job.version && cache.stamp === stamp.get()?.stamp ? cache.parts :
      new Map(this.db.prepare('SELECT path,body FROM part WHERE job=? AND until IS NULL').all(job.id)
        .map(row => [String(row.path), { body: String(row.body) }]))
    let committed: unknown
    const result = this.write(() => {
      const { state, version, intent } = this.active(job, true)
      if (intent === 'STOP') throw Error('Stopped extraction')
      const prior = this.db.prepare('SELECT seq,digest,version FROM checkpoint WHERE job=? AND attempt=? ORDER BY seq DESC LIMIT 1')
        .get(job.id, job.attempt)
      if (prior?.seq === seq) {
        if (prior.digest === digest) return { version, duplicate: true, intent }
        this.db.prepare("UPDATE job SET state='failed',attempt=NULL,error='conflict' WHERE id=? AND state='running'").run(job.id)
        return null
      }
      if (state !== 'running' || version !== job.version || seq !== Number(prior?.seq ?? 0) + 1)
        throw Error('Stale version or sequence gap')
      // A response that only reached the compute process can still cost another call after a crash.
      for (const id of answered) this.answered(job, id)
      if (final && (intent !== 'RUN' || this.db.prepare('SELECT 1 FROM call WHERE job=? AND attempt=? AND answered=0')
        .get(job.id, job.attempt))) throw Error('Cannot complete while draining')
      const next = version + 1
      this.db.prepare(`INSERT INTO checkpoint(job,version,selection,attempt,seq,digest,header) VALUES(?,?,?,?,?,?,?)`)
        .run(job.id, next, job.inputs.selectionId, job.attempt, seq, digest, header)
      const close = this.db.prepare('UPDATE part SET until=? WHERE job=? AND path=? AND until IS NULL')
      const open = this.db.prepare('INSERT INTO part(job,path,first,body) VALUES(?,?,?,?)')
      for (const [key, { body }] of live) if (parts.get(key)?.body !== body) close.run(next, job.id, key)
      for (const [key, { body }] of parts) if (live.get(key)?.body !== body) open.run(job.id, key, next, body)
      this.hook?.('snapshot')
      this.db.prepare('UPDATE job SET version=?,state=? WHERE id=?').run(next, final ? 'complete' : 'running', job.id)
      this.hook?.('commit')
      if (!final) committed = stamp.get()!.stamp
      return { version: next, duplicate: false, intent }
    })
    if (!result) throw Error('Publication conflict')
    if (!result.duplicate) this.#previous = final || this.db.isTransaction ? undefined :
      { id: job.id, version: result.version, stamp: committed, parts }
    return result
  }

  command(id: string, intent: 'PAUSE' | 'STOP') {
    this.write(() => {
      const change = this.db.prepare(`UPDATE job SET intent=?,state=CASE WHEN state='running' THEN state
        WHEN ?='STOP' THEN 'stopped' ELSE 'paused' END
        WHERE id=? AND state NOT IN ('complete','stopped') AND intent<>'STOP'`).run(intent, intent, id)
      if (!change.changes) throw Error('Terminal extraction')
    })
  }

  finish(job: Job, error?: string) {
    this.write(() => {
      const { intent } = this.active(job)
      const state = intent === 'STOP' ? 'stopped' : intent === 'PAUSE' ? 'paused' : 'failed'
      this.db.prepare('UPDATE job SET state=?,attempt=NULL,error=? WHERE id=?')
        .run(state, error ?? (state === 'failed' ? 'unexpected_exit' : null), job.id)
    })
  }

  recover() {
    this.write(() => this.db.exec(`
      UPDATE job SET state='paused',intent='PAUSE' WHERE state='queued';
      UPDATE job SET attempt=NULL WHERE state='complete' AND attempt IS NOT NULL;
      UPDATE job SET attempt=NULL,state=CASE intent
        WHEN 'STOP' THEN 'stopped' WHEN 'PAUSE' THEN 'paused' ELSE 'interrupted' END WHERE state='running';
    `))
  }

  resume(id: string, changed?: Inputs, clearUnknown = false) {
    this.write(() => {
      const { state, inputs } = this.get(id)
      if (!['interrupted', 'paused', 'failed'].includes(state))
        throw Error('Cannot resume extraction')
      if (changed) {
        if (changed.sourceRevisionId !== inputs.sourceRevisionId || changed.projectId !== inputs.projectId ||
            changed.strategy !== inputs.strategy || changed.generation !== inputs.generation)
          throw Error('Incompatible selection')
        this.db.prepare('INSERT INTO selection VALUES(?,?,?)').run(id, changed.selectionId, json(changed))
      }
      if (clearUnknown === true)
        this.db.prepare('UPDATE call SET answered=1 WHERE job=? AND answered=0').run(id)
      this.db.prepare("UPDATE job SET state='queued',intent='RUN',error=NULL,selection=? WHERE id=?")
        .run(changed?.selectionId ?? inputs.selectionId, id)
    })
  }

  calling(job: Job, callId: string) {
    this.write(() => {
      if (this.active(job).intent !== 'RUN') throw Error('Draining attempt')
      this.db.prepare('INSERT INTO call(job,id,attempt) VALUES(?,?,?)').run(job.id, callId, job.attempt)
    })
  }

  answered(job: Job, callId: string) {
    this.write(() => {
      this.active(job)
      const change = this.db.prepare('UPDATE call SET answered=1 WHERE job=? AND id=? AND attempt=?').run(job.id, callId, job.attempt)
      if (!change.changes) throw Error('Unknown model call')
    })
  }

  unknown(id: string): string[] {
    return this.db.prepare('SELECT id FROM call WHERE job=? AND answered=0 ORDER BY rowid').all(id).map(row => String(row.id))
  }
}
