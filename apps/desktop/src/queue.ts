import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type { DurableStatus } from 'extraction/durable-contract'
import { isRetiredNativePlaceholder } from 'extraction/value-disagreement'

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
  error: string | null
  createdAt: string
  controlVersion: number
  pendingSelection: string | null
  pendingResume: boolean
  generation: number
}
export type SelectionRow = {
  job: string
  id: string
  ordinal: number
  createdAt: string
  historicalSnapshot: number | null
  reprocessValueIds: string[]
  inputs: Inputs
}
export type CheckpointMeta = {
  version: number
  selection: string
  attempt: string
  seq: number
  digest: string
  createdAt: string
}
export type DurableCommandAction = 'pause' | 'resume' | 'stop' | 'retry' | 'editing' | 'discard'
export type ResumeRollback = {
  readonly previousSelectionId: string
  readonly replacementSelectionId?: string
  readonly clearedUnknownCallIds: readonly string[]
  readonly restoredCleanFloor?: number
}

export type DurableCommandInput = {
  id: string
  expectedVersion: number
  action: DurableCommandAction
}
export type DurableCommandResult = {
  controlVersion: number
  status: DurableStatus
  pendingResume: boolean
}
type Value = { id: string; selectionId: string; lineage?: unknown; [key: string]: unknown }
export type StoredAnswer = {
  reviewTokens?: [number, number | null][]
  text: string
  finish?: 'length'
  /** Only the first, interrupted call can retain the original guided system across a restart. */
  guidedSystem?: string
  promptDigest?: string
  stage?: string
  request?: {
    examples: unknown[]
    omissions: unknown[]
    budget: unknown
  }
} & (
  | { inputTokens: number; outputTokens: number; whitespaceLoop?: 'length'; terminalWhitespace?: true }
  | { inputTokens: null; outputTokens: null; whitespaceLoop: 'stream'; finish: 'length'; terminalWhitespace?: never }
)
export type Packet = {
  // Elapsed worker time for an uninterrupted first attempt, never queue or pause time.
  workerMs?: number
  snapshot: {
    values: Value[]
    records: unknown[]
    coverage: { processingComplete: boolean; openWriteErrors?: unknown[]; pendingListRanges?: unknown[]; [key: string]: unknown }
    [key: string]: unknown
  }
  answers: Record<string, StoredAnswer>
  /** Failed leaves removed from reuse at this checkpoint, retained for call history. */
  truncatedLeaves?: Record<string, StoredAnswer>
}
type Hook = (point: 'admit' | 'snapshot' | 'commit') => void

export function durableStatusOf(job: Pick<Job, 'state' | 'intent'>): DurableStatus {
  if (job.intent === 'STOP') return job.state === 'stopped' ? 'STOPPED' : 'STOPPING'
  if (job.state === 'complete') return 'COMPLETED'
  if (job.state === 'failed') return 'FAILED'
  if (job.state === 'stopped') return 'STOPPED'
  if (job.intent === 'PAUSE') {
    return job.state === 'paused' || job.state === 'interrupted' ? 'PAUSED' : 'PAUSING'
  }
  if (job.state === 'queued') return 'QUEUED'
  if (job.state === 'running') return 'RUNNING'
  return 'PAUSED'
}

export const jobSourceIndex = 'CREATE INDEX IF NOT EXISTS job_source ON job(source);'

export const schema = `
CREATE TABLE IF NOT EXISTS job(
  id TEXT PRIMARY KEY, request TEXT UNIQUE NOT NULL, fingerprint TEXT NOT NULL,
  source TEXT NOT NULL, project TEXT NOT NULL, selection TEXT NOT NULL, priority INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('queued','running','interrupted','paused','stopped','complete','failed')),
  intent TEXT NOT NULL CHECK(intent IN ('RUN','PAUSE','STOP')),
  attempt TEXT, epoch INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 0, error TEXT,
  createdAt TEXT NOT NULL,
  controlVersion INTEGER NOT NULL DEFAULT 0,
  pendingSelection TEXT,
  pendingResume INTEGER NOT NULL DEFAULT 0 CHECK(pendingResume IN (0,1)),
  generation INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY(id,selection) REFERENCES selection(job,id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY(id,pendingSelection) REFERENCES selection(job,id) DEFERRABLE INITIALLY DEFERRED
) STRICT;
${jobSourceIndex}
CREATE TABLE IF NOT EXISTS selection(
  job TEXT REFERENCES job(id) ON DELETE CASCADE, id TEXT, ordinal INTEGER NOT NULL DEFAULT 1,
  createdAt TEXT NOT NULL, historicalSnapshot INTEGER,
  reprocessValueIds TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(reprocessValueIds)),
  inputs TEXT NOT NULL CHECK(json_valid(inputs)),
  PRIMARY KEY(job,id), UNIQUE(job,ordinal)
) STRICT;
CREATE TABLE IF NOT EXISTS checkpoint(
  job TEXT, version INTEGER, selection TEXT NOT NULL, attempt TEXT NOT NULL, seq INTEGER NOT NULL,
  digest TEXT NOT NULL, header TEXT NOT NULL, format INTEGER NOT NULL DEFAULT 1,
  createdAt TEXT NOT NULL,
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
CREATE TABLE IF NOT EXISTS command(
  id TEXT PRIMARY KEY, job TEXT NOT NULL REFERENCES job(id) ON DELETE CASCADE,
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  response TEXT NOT NULL CHECK(json_valid(response))
) STRICT;
CREATE INDEX IF NOT EXISTS job_commands ON command(job);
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
  private readonly deletingDocuments = new Set<string>()
  private activeClaim?: { id: string; at: number }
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

  /** A worker can take time to drain. Keep the document reserved across that
   * await without holding SQLite's writer lock or blocking unrelated PDFs. */
  async duringDocumentDeletion<T>(documentId: string, remove: () => Promise<T>): Promise<T> {
    this.assertDocumentAvailable(documentId)
    this.deletingDocuments.add(documentId)
    try { return await remove() }
    finally { this.deletingDocuments.delete(documentId) }
  }

  assertDocumentAvailable(documentId: string) {
    if (this.deletingDocuments.has(documentId)) throw Error('document_busy')
  }

  private assertSourceAvailable(id: string) {
    if (!this.deletingDocuments.size) return
    const source = this.db.prepare('SELECT documentId FROM source_revision WHERE id=?').get(id)
    if (source) this.assertDocumentAvailable(String(source.documentId))
  }

  admit(request: string, inputs: Inputs, priority = 1): Job {
    const body = json(inputs), fingerprint = hash(body)
    return this.write(() => {
      const admitted = this.db.prepare('SELECT id,fingerprint FROM job WHERE request=?').get(request)
      if (admitted) {
        if (admitted.fingerprint !== fingerprint) throw Error('Request conflict')
        return this.get(String(admitted.id))
      }
      this.assertSourceAvailable(inputs.sourceRevisionId)
      // Same rule as Studio. Runs check the latest attempt on this revision under the
      // writer lock, while an explicitly selected pilot or batch owns independent work.
      if (!inputs.batchId || (inputs.mode !== 'batch' && inputs.mode !== 'sample')) {
        const last = this.db.prepare('SELECT state FROM job WHERE source=? ORDER BY rowid DESC LIMIT 1')
          .get(inputs.sourceRevisionId)
        if (last && last.state !== 'complete' && last.state !== 'stopped') throw Error('document_busy')
      }
      const id = randomUUID()
      const now = new Date().toISOString()
      this.db.prepare(`INSERT INTO job(id,request,fingerprint,source,project,selection,priority,state,intent,createdAt)
        VALUES(?,?,?,?,?,?,?,'queued','RUN',?)`)
        .run(id, request, fingerprint, inputs.sourceRevisionId, inputs.projectId, inputs.selectionId, priority, now)
      this.db.prepare(`INSERT INTO selection(job,id,ordinal,createdAt,historicalSnapshot,reprocessValueIds,inputs)
        VALUES(?,?,1,?,NULL,'[]',?)`).run(id, inputs.selectionId, now, body)
      this.hook?.('admit')
      return this.get(id)
    })
  }

  get(id: string): Job {
    const row = this.db.prepare(`SELECT j.id,j.state,j.intent,j.attempt,j.epoch,j.version,j.error,
      j.createdAt,j.controlVersion,j.pendingSelection,j.pendingResume,j.generation,s.inputs
      FROM job j JOIN selection s ON s.job=j.id AND s.id=j.selection WHERE j.id=?`).get(id)
    if (!row) throw Error('Unknown extraction')
    return {
      id: String(row.id),
      state: String(row.state) as Job['state'],
      intent: String(row.intent) as Job['intent'],
      attempt: row.attempt == null ? null : String(row.attempt),
      epoch: Number(row.epoch),
      version: Number(row.version),
      error: row.error == null ? null : String(row.error),
      createdAt: String(row.createdAt),
      controlVersion: Number(row.controlVersion),
      pendingSelection: row.pendingSelection == null ? null : String(row.pendingSelection),
      pendingResume: row.pendingResume === 1,
      generation: Number(row.generation),
      inputs: JSON.parse(String(row.inputs)),
    }
  }

  selections(id: string): SelectionRow[] {
    return this.db.prepare(`SELECT job,id,ordinal,createdAt,historicalSnapshot,reprocessValueIds,inputs
      FROM selection WHERE job=? ORDER BY ordinal ASC`).all(id).map(row => ({
      job: String(row.job),
      id: String(row.id),
      ordinal: Number(row.ordinal),
      createdAt: String(row.createdAt),
      historicalSnapshot: row.historicalSnapshot == null ? null : Number(row.historicalSnapshot),
      reprocessValueIds: JSON.parse(String(row.reprocessValueIds)) as string[],
      inputs: JSON.parse(String(row.inputs)) as Inputs,
    }))
  }

  selection(id: string, selectionId: string): SelectionRow | undefined {
    const row = this.db.prepare(`SELECT job,id,ordinal,createdAt,historicalSnapshot,reprocessValueIds,inputs
      FROM selection WHERE job=? AND id=?`).get(id, selectionId)
    if (!row) return undefined
    return {
      job: String(row.job),
      id: String(row.id),
      ordinal: Number(row.ordinal),
      createdAt: String(row.createdAt),
      historicalSnapshot: row.historicalSnapshot == null ? null : Number(row.historicalSnapshot),
      reprocessValueIds: JSON.parse(String(row.reprocessValueIds)) as string[],
      inputs: JSON.parse(String(row.inputs)) as Inputs,
    }
  }

  checkpoints(id: string): CheckpointMeta[] {
    return this.db.prepare(`SELECT version,selection,attempt,seq,digest,createdAt
      FROM checkpoint WHERE job=? ORDER BY version ASC`).all(id).map(row => ({
      version: Number(row.version),
      selection: String(row.selection),
      attempt: String(row.attempt),
      seq: Number(row.seq),
      digest: String(row.digest),
      createdAt: String(row.createdAt),
    }))
  }

  runningMs(id: string): number | undefined {
    if (this.activeClaim?.id === id) return performance.now() - this.activeClaim.at
  }

  claim(): Job | undefined {
    return this.write(() => {
      const next = this.db.prepare(`UPDATE job SET epoch=epoch+1,attempt=?,state='running'
        WHERE id=(SELECT id FROM job WHERE state='queued' AND intent='RUN' ORDER BY priority,rowid LIMIT 1)
        AND state='queued' AND intent='RUN' RETURNING id`).get(randomUUID())
      if (next) this.activeClaim = { id: String(next.id), at: performance.now() }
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
      const now = new Date().toISOString()
      this.db.prepare(`INSERT INTO checkpoint(job,version,selection,attempt,seq,digest,header,createdAt) VALUES(?,?,?,?,?,?,?,?)`)
        .run(job.id, next, job.inputs.selectionId, job.attempt, seq, digest, header, now)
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
      const change = this.db.prepare(`UPDATE job SET intent=?,
        pendingResume=0,
        pendingSelection=CASE WHEN ?='STOP' THEN NULL ELSE pendingSelection END,
        controlVersion=controlVersion+1,
        state=CASE WHEN state='running' THEN state
          WHEN ?='STOP' THEN 'stopped' ELSE 'paused' END
        WHERE id=? AND state NOT IN ('complete','stopped') AND intent<>'STOP'`).run(intent, intent, intent, id)
      if (!change.changes) throw Error('Terminal extraction')
    })
  }

  durableCommand(
    id: string,
    cmd: DurableCommandInput,
    options?: { clearUnknown?: boolean; hasUnknown?: () => boolean; beforeResume?: (inputs: Inputs) => void },
  ): {
    response: DurableCommandResult
    replayed: boolean
    signalWorker?: 'PAUSE' | 'STOP'
    schedule: boolean
    resumeRollback?: ResumeRollback
  } {
    return this.write(() => {
      const payload = json(cmd)
      const prior = this.db.prepare('SELECT job,payload,response FROM command WHERE id=?').get(cmd.id)
      if (prior) {
        if (String(prior.job) !== id || String(prior.payload) !== payload) {
          throw Error('control_conflict')
        }
        return {
          response: JSON.parse(String(prior.response)) as DurableCommandResult,
          replayed: true,
          schedule: false,
        }
      }
      const head = this.get(id)
      if (head.controlVersion !== cmd.expectedVersion) throw Error('control_conflict')
      if (head.intent === 'STOP') throw Error('terminal_extraction')
      if (head.state === 'complete' && (cmd.action === 'pause' || cmd.action === 'stop')) {
        throw Error('control_conflict')
      }
      const idle = ['paused', 'interrupted', 'failed', 'complete'].includes(head.state)
      let signalWorker: 'PAUSE' | 'STOP' | undefined
      let schedule = false
      let resumeRollback: ResumeRollback | undefined
      if (cmd.action === 'resume' || cmd.action === 'retry') {
        this.assertSourceAvailable(head.inputs.sourceRevisionId)
        if (head.pendingSelection) throw Error('control_conflict')
        if (head.state === 'complete') throw Error('control_conflict')
        if (idle) {
          if (options?.hasUnknown?.() && options.clearUnknown !== true) throw Error('unknown_call')
          options?.beforeResume?.(head.inputs)
          const clearedUnknownCallIds = options?.clearUnknown === true ? this.unknown(id) : []
          if (options?.clearUnknown === true) {
            this.db.prepare('UPDATE call SET answered=1 WHERE job=? AND answered=0').run(id)
          }
          this.db.prepare("UPDATE job SET state='queued',intent='RUN',error=NULL,pendingResume=0 WHERE id=?").run(id)
          schedule = true
          resumeRollback = {
            previousSelectionId: head.inputs.selectionId,
            clearedUnknownCallIds,
          }
        } else if (head.intent === 'PAUSE') {
          this.db.prepare('UPDATE job SET pendingResume=1 WHERE id=?').run(id)
        } else {
          throw Error('control_conflict')
        }
      } else if (cmd.action === 'pause' || cmd.action === 'editing') {
        const editing = cmd.action === 'editing'
        this.db.prepare(`UPDATE job SET intent='PAUSE',pendingResume=0,
          pendingSelection=CASE WHEN ? THEN coalesce(pendingSelection,selection) ELSE pendingSelection END,
          state=CASE WHEN state='queued' THEN 'paused' ELSE state END
          WHERE id=?`).run(editing ? 1 : 0, id)
        if (head.state === 'running') signalWorker = 'PAUSE'
      } else if (cmd.action === 'stop') {
        this.db.prepare(`UPDATE job SET intent='STOP',pendingResume=0,pendingSelection=NULL,
          state=CASE WHEN state='running' THEN state ELSE 'stopped' END
          WHERE id=?`).run(id)
        if (head.state === 'running') signalWorker = 'STOP'
      } else {
        // discard
        this.db.prepare('UPDATE job SET pendingSelection=NULL,pendingResume=0 WHERE id=?').run(id)
      }
      this.db.prepare('UPDATE job SET controlVersion=controlVersion+1 WHERE id=?').run(id)
      const next = this.get(id)
      const response: DurableCommandResult = {
        controlVersion: next.controlVersion,
        status: durableStatusOf(next),
        pendingResume: next.pendingResume,
      }
      this.db.prepare('INSERT INTO command(id,job,payload,response) VALUES(?,?,?,?)')
        .run(cmd.id, id, payload, json(response))
      return { response, replayed: false, signalWorker, schedule, ...(resumeRollback ? { resumeRollback } : {}) }
    })
  }

  stageSelection(
    id: string,
    expectedVersion: number,
    inputs: Inputs,
  ): { selectionId: string; controlVersion: number; signalWorker?: 'PAUSE' } {
    return this.write(() => {
      const head = this.get(id)
      if (head.controlVersion !== expectedVersion) throw Error('control_conflict')
      if (head.intent === 'STOP') throw Error('terminal_extraction')
      if (
        inputs.sourceRevisionId !== head.inputs.sourceRevisionId ||
        inputs.projectId !== head.inputs.projectId ||
        inputs.strategy !== head.inputs.strategy ||
        inputs.generation !== head.inputs.generation
      ) {
        throw Error('selection_invalid')
      }
      const nextOrd = Number(
        this.db.prepare('SELECT coalesce(max(ordinal),0)+1 AS n FROM selection WHERE job=?').get(id)!.n,
      )
      const now = new Date().toISOString()
      this.db.prepare(`INSERT INTO selection(job,id,ordinal,createdAt,historicalSnapshot,reprocessValueIds,inputs)
        VALUES(?,?,?,?,NULL,'[]',?)`).run(id, inputs.selectionId, nextOrd, now, json(inputs))
      this.db.prepare(`UPDATE job SET pendingSelection=?,intent='PAUSE',pendingResume=0,
        state=CASE WHEN state='queued' THEN 'paused' ELSE state END,
        controlVersion=controlVersion+1 WHERE id=?`).run(inputs.selectionId, id)
      return {
        selectionId: inputs.selectionId,
        controlVersion: expectedVersion + 1,
        ...(head.state === 'running' ? { signalWorker: 'PAUSE' as const } : {}),
      }
    })
  }

  /**
   * P4R6-3: Returns the pre-restore checkpoint version floor recorded by backup/restore for a
   * suspended restored job (`0` for ordinary non-restored jobs).
   */
  restoredCleanFloor(jobId: string): number {
    try {
      const hasPref = !!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='preference'").get()
      if (!hasPref) return 0
      const row = this.db.prepare("SELECT value FROM preference WHERE key='restoredCleanFloor'").get() as
        | { value?: string }
        | undefined
      if (!row || typeof row.value !== 'string') return 0
      const parsed = JSON.parse(row.value) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 0
      const val = (parsed as Record<string, unknown>)[jobId]
      return typeof val === 'number' && Number.isSafeInteger(val) && val > 0 ? val : 0
    } catch {
      return 0
    }
  }

  private restoreRestoredCleanFloorInTx(jobId: string, floor: number): void {
    if (!Number.isSafeInteger(floor) || floor <= 0) return
    try {
      const hasPref = !!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='preference'").get()
      if (!hasPref) return
      const existing: Record<string, number> = {}
      const row = this.db.prepare("SELECT value FROM preference WHERE key='restoredCleanFloor'").get() as
        | { value?: string }
        | undefined
      if (row && typeof row.value === 'string') {
        try {
          const parsed = JSON.parse(row.value) as unknown
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
              if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) existing[k] = v
            }
          }
        } catch { /* replace malformed map */ }
      }
      if ((existing[jobId] ?? 0) < floor) {
        existing[jobId] = floor
        this.db
          .prepare("INSERT INTO preference(key, value) VALUES('restoredCleanFloor', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
          .run(JSON.stringify(existing))
      }
    } catch { /* ignore preference errors */ }
  }

  private clearRestoredCleanFloorInTx(jobId: string): void {
    try {
      const hasPref = !!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='preference'").get()
      if (!hasPref) return
      const row = this.db.prepare("SELECT value FROM preference WHERE key='restoredCleanFloor'").get() as
        | { value?: string }
        | undefined
      if (!row || typeof row.value !== 'string') return
      const parsed = JSON.parse(row.value) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      const map = parsed as Record<string, unknown>
      if (!(jobId in map)) return
      delete map[jobId]
      if (Object.keys(map).length === 0) {
        this.db.prepare("DELETE FROM preference WHERE key='restoredCleanFloor'").run()
      } else {
        this.db
          .prepare("UPDATE preference SET value=? WHERE key='restoredCleanFloor'")
          .run(JSON.stringify(map))
      }
    } catch { /* ignore malformed preference */ }
  }

  adoptSelection(
    id: string,
    expectedVersion: number,
    selectionId: string,
    reprocessValueIds: readonly string[],
  ): { selectionId: string; controlVersion: number } {
    return this.write(() => {
      const head = this.get(id)
      if (head.controlVersion !== expectedVersion) throw Error('control_conflict')
      if (
        !['paused', 'interrupted', 'failed', 'complete'].includes(head.state) ||
        head.intent === 'STOP' ||
        head.pendingSelection !== selectionId ||
        selectionId === head.inputs.selectionId
      ) {
        throw Error('control_conflict')
      }
      // P4R5-3: Enforce the cleanRestartAfterVersion boundary during adoption so Change inputs
      // before the replacement provider produces a checkpoint can NEVER adopt or selectively
      // reprocess snapshots produced by the previous provider.
      const stagedRow = this.selection(id, selectionId)
      const headFloor =
        typeof head.inputs.cleanRestartAfterVersion === 'number' &&
        Number.isSafeInteger(head.inputs.cleanRestartAfterVersion) &&
        head.inputs.cleanRestartAfterVersion > 0
          ? head.inputs.cleanRestartAfterVersion
          : 0
      const stagedFloor =
        stagedRow &&
        typeof stagedRow.inputs.cleanRestartAfterVersion === 'number' &&
        Number.isSafeInteger(stagedRow.inputs.cleanRestartAfterVersion) &&
        stagedRow.inputs.cleanRestartAfterVersion > 0
          ? stagedRow.inputs.cleanRestartAfterVersion
          : 0
      const restoredFloor = this.restoredCleanFloor(id)
      const cleanFloor = Math.max(headFloor, stagedFloor, restoredFloor)
      const hasPostRestartSnapshot = head.version > cleanFloor
      if (!hasPostRestartSnapshot && reprocessValueIds.length > 0) {
        throw Error('selection_invalid')
      }
      const snapshot = hasPostRestartSnapshot ? this.latest(id, head.version)?.snapshot : undefined
      const values = (snapshot?.values ?? []).filter(
        value => !isRetiredNativePlaceholder(value),
      )
      if (reprocessValueIds.some(v => !values.some(saved => saved.id === v))) {
        throw Error('selection_invalid')
      }
      // Adoption resumes this job independently. Only admission of a new single
      // extraction checks for another unfinished run on the same PDF.
      if (stagedRow && cleanFloor > stagedFloor) {
        const nextInputs = { ...stagedRow.inputs, cleanRestartAfterVersion: cleanFloor } as typeof stagedRow.inputs
        delete nextInputs.cleanRestart
        this.db
          .prepare('UPDATE selection SET inputs=? WHERE job=? AND id=?')
          .run(json(nextInputs), id, selectionId)
      }
      if (restoredFloor > 0) {
        this.clearRestoredCleanFloorInTx(id)
      }
      this.db.prepare('UPDATE selection SET historicalSnapshot=?,reprocessValueIds=? WHERE job=? AND id=?')
        .run(hasPostRestartSnapshot ? head.version : null, JSON.stringify([...reprocessValueIds]), id, selectionId)
      this.db.prepare(`UPDATE job SET selection=?,pendingSelection=NULL,generation=generation+1,
        pendingResume=0,state='paused',intent='PAUSE',error=NULL,controlVersion=controlVersion+1
        WHERE id=?`).run(selectionId, id)
      return { selectionId, controlVersion: expectedVersion + 1 }
    })
  }

  finish(job: Job, error?: string) {
    this.write(() => {
      const { intent, pendingResume, pendingSelection } = this.active(job)
      const hasUnknown = !!this.db.prepare('SELECT 1 FROM call WHERE job=? AND answered=0 LIMIT 1').get(job.id)
      if (intent === 'PAUSE' && pendingResume && !pendingSelection && !hasUnknown && !error) {
        this.db.prepare("UPDATE job SET state='queued',intent='RUN',attempt=NULL,error=NULL,pendingResume=0 WHERE id=?")
          .run(job.id)
        return
      }
      const state = intent === 'STOP' ? 'stopped' : intent === 'PAUSE' ? 'paused' : 'failed'
      this.db.prepare('UPDATE job SET state=?,attempt=NULL,error=?,pendingResume=0 WHERE id=?')
        .run(state, error ?? (state === 'failed' ? 'unexpected_exit' : null), job.id)
    })
  }

  /**
   * P4R8-7: Atomically restores cleared unknown-outcome warnings, previous selection (removing an
   * unused replacement / clean-restart selection), and `restoredCleanFloor` when worker preflight
   * rejects a resumed job BEFORE launching any extraction worker or dispatching billable work.
   */
  finishWithPreflightRollback(job: Job, error: string | undefined, rollback: ResumeRollback) {
    this.write(() => {
      const { intent, pendingResume, pendingSelection } = this.active(job)
      const currentVersion = Number(this.db.prepare('SELECT version FROM job WHERE id=?').get(job.id)?.version ?? -1)
      if (currentVersion === job.version) {
        if (rollback.clearedUnknownCallIds.length > 0) {
          const restoreCall = this.db.prepare('UPDATE call SET answered=0 WHERE job=? AND id=?')
          for (const callId of rollback.clearedUnknownCallIds) {
            restoreCall.run(job.id, callId)
          }
        }
        if (
          rollback.replacementSelectionId &&
          rollback.replacementSelectionId !== rollback.previousSelectionId &&
          pendingSelection !== rollback.replacementSelectionId
        ) {
          const usedByCp = this.db
            .prepare('SELECT 1 FROM checkpoint WHERE job=? AND selection=? LIMIT 1')
            .get(job.id, rollback.replacementSelectionId)
          if (!usedByCp) {
            this.db
              .prepare('UPDATE job SET selection=? WHERE id=? AND selection=?')
              .run(rollback.previousSelectionId, job.id, rollback.replacementSelectionId)
            this.db
              .prepare('DELETE FROM selection WHERE job=? AND id=?')
              .run(job.id, rollback.replacementSelectionId)
          }
        }
        if (rollback.restoredCleanFloor && rollback.restoredCleanFloor > 0) {
          this.restoreRestoredCleanFloorInTx(job.id, rollback.restoredCleanFloor)
        }
      }
      const hasUnknown = !!this.db.prepare('SELECT 1 FROM call WHERE job=? AND answered=0 LIMIT 1').get(job.id)
      if (intent === 'PAUSE' && pendingResume && !pendingSelection && !hasUnknown && !error) {
        this.db.prepare("UPDATE job SET state='queued',intent='RUN',attempt=NULL,error=NULL,pendingResume=0 WHERE id=?")
          .run(job.id)
        return
      }
      const state = intent === 'STOP' ? 'stopped' : intent === 'PAUSE' ? 'paused' : 'failed'
      this.db.prepare('UPDATE job SET state=?,attempt=NULL,error=?,pendingResume=0 WHERE id=?')
        .run(state, error ?? (state === 'failed' ? 'unexpected_exit' : null), job.id)
    })
  }

  recover() {
    this.write(() => this.db.exec(`
      UPDATE job SET state='paused',intent='PAUSE',pendingResume=0 WHERE state='queued';
      UPDATE job SET attempt=NULL,pendingResume=0 WHERE state='complete' AND attempt IS NOT NULL;
      UPDATE job SET attempt=NULL,pendingResume=0,state=CASE intent
        WHEN 'STOP' THEN 'stopped' WHEN 'PAUSE' THEN 'paused' ELSE 'interrupted' END WHERE state='running';
    `))
  }

  resume(
    id: string,
    changed?: Inputs,
    clearUnknown = false,
    opts?: {
      expectedSelectionId?: string
      expectedControlVersion?: number
      cleanRestart?: boolean
    },
  ): ResumeRollback {
    return this.write(() => {
      const { state, version, inputs, pendingSelection, controlVersion } = this.get(id)
      this.assertSourceAvailable(inputs.sourceRevisionId)
      if (opts?.expectedControlVersion !== undefined && controlVersion !== opts.expectedControlVersion) {
        throw Error('control_conflict')
      }
      if (opts?.expectedSelectionId !== undefined && inputs.selectionId !== opts.expectedSelectionId) {
        throw Error('control_conflict')
      }
      if (!['interrupted', 'paused', 'failed'].includes(state))
        throw Error('Cannot resume extraction')
      if (pendingSelection)
        throw Error('selection_pending')
      const clearedUnknownCallIds = clearUnknown === true ? this.unknown(id) : []
      let clearedRestoredFloor: number | undefined
      let replacementSelectionId: string | undefined
      if (changed) {
        if (changed.sourceRevisionId !== inputs.sourceRevisionId || changed.projectId !== inputs.projectId ||
            changed.strategy !== inputs.strategy || changed.generation !== inputs.generation)
          throw Error('Incompatible selection')
        const nextOrd = Number(
          this.db.prepare('SELECT coalesce(max(ordinal),0)+1 AS n FROM selection WHERE job=?').get(id)!.n,
        )
        const headFloor =
          typeof inputs.cleanRestartAfterVersion === 'number' &&
          Number.isSafeInteger(inputs.cleanRestartAfterVersion) &&
          inputs.cleanRestartAfterVersion > 0
            ? inputs.cleanRestartAfterVersion
            : 0
        const restoredFloor = this.restoredCleanFloor(id)
        const changedFloor =
          typeof changed.cleanRestartAfterVersion === 'number' &&
          Number.isSafeInteger(changed.cleanRestartAfterVersion) &&
          changed.cleanRestartAfterVersion > 0
            ? changed.cleanRestartAfterVersion
            : 0
        const effectiveFloor = Math.max(headFloor, changedFloor, restoredFloor)
        const persistedChanged =
          effectiveFloor > changedFloor
            ? ({ ...changed, cleanRestartAfterVersion: effectiveFloor } as typeof changed)
            : changed
        // P4R2-10 + P4R4-13 + P4R6-3 + P4R7-3: Preserve pending adoption metadata (historicalSnapshot
        // & reprocessValueIds) across single-role target changes, EXCEPT when the researcher chose a
        // clean replacement restart (`cleanRestart: true`) or a clean-restart floor covers the latest
        // checkpoint (including restored jobs from both current and pre-preference older backups).
        const isCleanBoundary = opts?.cleanRestart === true || (effectiveFloor > 0 && version <= effectiveFloor)
        const prevSel = isCleanBoundary ? null : this.selection(id, inputs.selectionId)
        const carryHistorical = prevSel && prevSel.historicalSnapshot !== null ? prevSel.historicalSnapshot : null
        const carryReprocess = prevSel && prevSel.reprocessValueIds.length > 0 ? prevSel.reprocessValueIds : []
        const now = new Date().toISOString()
        this.db.prepare(`INSERT INTO selection(job,id,ordinal,createdAt,historicalSnapshot,reprocessValueIds,inputs)
          VALUES(?,?,?,?,?,?,?)`).run(
          id,
          persistedChanged.selectionId,
          nextOrd,
          now,
          carryHistorical,
          JSON.stringify(carryReprocess),
          json(persistedChanged),
        )
        replacementSelectionId = persistedChanged.selectionId
        if (restoredFloor > 0) {
          clearedRestoredFloor = restoredFloor
          this.clearRestoredCleanFloorInTx(id)
        }
      }
      if (clearUnknown === true)
        this.db.prepare('UPDATE call SET answered=1 WHERE job=? AND answered=0').run(id)
      this.db.prepare(`UPDATE job SET state='queued',intent='RUN',error=NULL,pendingResume=0,
        selection=?,controlVersion=controlVersion+1 WHERE id=?`)
        .run(changed?.selectionId ?? inputs.selectionId, id)
      return {
        previousSelectionId: inputs.selectionId,
        ...(replacementSelectionId ? { replacementSelectionId } : {}),
        clearedUnknownCallIds,
        ...(clearedRestoredFloor ? { restoredCleanFloor: clearedRestoredFloor } : {}),
      }
    })
  }

  /**
   * Merge committed non-truncated answers across prior selections up to `upToVersion` (newest answer per key wins).
   * When `afterVersion` is specified, includes ONLY checkpoints committed strictly after `afterVersion`
   * (used by P4R3-12 to separate post-adoption answers from pre-adoption excluded answers).
   */
  allPriorAnswers(
    id: string,
    upToVersion: number,
    excludeSelection?: string,
    afterVersion?: number,
  ): Packet['answers'] {
    if (upToVersion <= 0) return {}
    if (afterVersion !== undefined && upToVersion <= afterVersion) return {}
    const minVer = afterVersion ?? 0
    const rows = excludeSelection
      ? this.db
          .prepare(
            `SELECT max(version) AS ver FROM checkpoint
             WHERE job=? AND version>? AND version<=? AND selection<>?
             GROUP BY selection
             ORDER BY ver ASC`,
          )
          .all(id, minVer, upToVersion, excludeSelection)
      : this.db
          .prepare(
            `SELECT max(version) AS ver FROM checkpoint
             WHERE job=? AND version>? AND version<=?
             GROUP BY selection
             ORDER BY ver ASC`,
          )
          .all(id, minVer, upToVersion)
    const merged: Packet['answers'] = Object.create(null)
    for (const row of rows) {
      const packet = this.latest(id, Number(row.ver))
      if (!packet) continue
      for (const [key, answer] of Object.entries(packet.answers)) {
        // Never reuse unrecovered truncated (`finish: 'length'`) replies across selections (#5).
        if (answer?.finish === 'length') continue
        merged[key] = answer
      }
    }
    return merged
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
