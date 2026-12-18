import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { PILOT_BATCH_SELECTION_LIMIT } from 'extraction/batch'
import { parseSavedSchemaDefinition, strategyOf } from 'extraction/schema'
import { activeSettings } from 'extraction/extraction-method'
import { validateExecutableDefinition } from './definition.ts'
import { fingerprint } from './queue.ts'
import { z } from 'zod'
import type { Job, Queue } from './queue.ts'
import type { Library, Source } from './library.ts'
import { pinnedTarget as target, type CodexAccountPin, type Target } from './connections.ts'

export type AdmissionCodexPin = {
  readonly codexAuthEpoch: number
  readonly codexAccountPin: CodexAccountPin
}
type Worker = { finished: Promise<void>; control(intent: 'PAUSE' | 'STOP'): void }
type Run = (job: Job, source: Source, signal: AbortSignal, codexPin?: AdmissionCodexPin) => Promise<Worker>
export type Request = {
  request: string; projectId: string; sourceIds: string[]; schemaId: string
  mode: 'sample' | 'single' | 'batch'; target: Target; catalogConcurrency?: number
}

const request = z.strictObject({
  request: z.uuid(), projectId: z.uuid(), sourceIds: z.array(z.uuid()).min(1), schemaId: z.uuid(),
  mode: z.enum(['sample', 'single', 'batch']), target, catalogConcurrency: z.int().min(1).max(4).default(1),
})
const preflightErrors = new Set([
  'credential_rejected', 'model_not_found', 'incompatible_schema', 'credential_missing', 'keyring_unavailable', 'provider_unavailable', 'connection_changed', 'connection_missing',
  'codex_not_installed', 'codex_update_required', 'codex_corrupted', 'codex_unsupported_target', 'codex_unsafe_path', 'codex_platform_blocked',
])
function options(strategy: 'ARTICLE' | 'CATALOG') {
  return { strategy: strategy.toLowerCase(), ...activeSettings({}, strategy) }
}

/** Accept current Desktop admissions and historical Desktop pins (Catalog v12, Article without batches_version). */
export function supportedOptions(strategy: 'ARTICLE' | 'CATALOG', candidate: unknown): boolean {
  const current = options(strategy)
  if (isDeepStrictEqual(candidate, current)) return true
  if (strategy === 'CATALOG') {
    const unified = (current as { unified: Record<string, unknown> }).unified
    return isDeepStrictEqual(candidate, { ...current, unified: { ...unified, entry_version: 12 } })
  }
  const { batches_version: _, ...legacyArticle } = (current as { article: Record<string, unknown> }).article
  return isDeepStrictEqual(candidate, { ...current, article: legacyArticle })
}

export class Engine {
  private readonly q: Queue
  private readonly library: Library
  private readonly run: Run
  private readonly getCodexAuthEpoch?: () => number
  private readonly admissionCodexPins = new Map<string, AdmissionCodexPin>()
  private pump?: Promise<void>
  private closing?: Promise<void>
  private active?: { id: string; control: Worker['control'] }
  private unsaved = false

  constructor(q: Queue, library: Library, run: Run, getCodexAuthEpoch?: () => number) {
    this.q = q
    this.library = library
    this.run = run
    this.getCodexAuthEpoch = getCodexAuthEpoch
  }

  admit(input: Request): Job[] {
    if (this.closing) throw Error('draining')
    const checked = request.safeParse(input)
    if (!checked.success) throw Error('invalid_request')
    const { request: id, projectId, sourceIds, schemaId, target, mode } = checked.data
    const digest = fingerprint(checked.data)
    // The first job owns the request ID. Its fingerprint survives explicit selection changes.
    const keys = sourceIds.map((_, i) => i ? id + '/' + i : id)
    const prior = this.q.db.prepare('SELECT id FROM job WHERE request=?')
    if (prior.get(id)) return keys.map(key => {
      const row = prior.get(key)
      const saved = row && this.q.get(String(row.id))
      if (!saved || saved.inputs.requestDigest !== digest) throw Error('request_conflict')
      return saved
    })

    const revision = this.library.schema(schemaId)
    if (revision.projectId !== projectId || new Set(sourceIds).size !== sourceIds.length ||
        (mode === 'single' && sourceIds.length !== 1) ||
        (mode === 'sample' && sourceIds.length > PILOT_BATCH_SELECTION_LIMIT)) throw Error('invalid_request')
    const schema = validateExecutableDefinition(revision.definition)
    const latest = this.q.db.prepare(
      'SELECT id FROM schema_revision WHERE extractionSchemaId=? ORDER BY revisionNumber DESC LIMIT 1',
    ).get(revision.extractionSchemaId)
    if (!latest || String(latest.id) !== revision.id) throw Error('stale_schema')
    if (mode === 'batch' && !revision.approved) throw Error('schema_unapproved')
    const strategy = strategyOf(schema.recordScope)
    const current = new Map(this.library.sources(projectId).map(source => [source.id, source]))
    const batchId = mode === 'batch' || mode === 'sample' ? randomUUID() : undefined
    const inputs = sourceIds.map(sourceRevisionId => {
      const source = current.get(sourceRevisionId)
      if (!source) throw Error('source_missing')
      return {
        projectId, sourceRevisionId, documentId: source.documentId, sourceName: source.name,
        sourceSha256: source.sha256, sourceDigest: source.digest, generation: source.generation,
        incompletePages: source.info.incompletePages ?? [], schemaRevisionId: schemaId, schema,
        selectionId: randomUUID(), target, model: target.model, options: options(strategy), strategy,
        catalogConcurrency: strategy === 'CATALOG' ? checked.data.catalogConcurrency : 1, mode, requestDigest: digest,
        ...(batchId && { batchId }),
      }
    })
    const jobs = this.q.write(() => inputs.map((selection, i) => this.q.admit(keys[i]!, selection)))
    if (target.provider === 'codex-cli') {
      const pin: AdmissionCodexPin = {
        codexAuthEpoch: this.getCodexAuthEpoch?.() ?? 0,
        codexAccountPin: {},
      }
      for (const job of jobs) this.admissionCodexPins.set(job.id, pin)
    }
    this.schedule()
    return jobs
  }

  resume(id: string, confirmedUnknown: boolean, change?: Target) {
    if (this.closing) throw Error('draining')
    if (confirmedUnknown !== true && this.q.unknown(id).length) throw Error('unknown_call')
    const replacement = target.optional().safeParse(change)
    if (!replacement.success) throw Error('invalid_connection')
    const existing = this.q.get(id)
    this.q.resume(id, replacement.data && {
      ...existing.inputs, target: replacement.data, model: replacement.data.model, selectionId: randomUUID(),
    }, confirmedUnknown === true)
    const effectiveProvider = replacement.data?.provider ?? (existing.inputs.target as { provider?: unknown } | undefined)?.provider
    if (effectiveProvider === 'codex-cli') {
      this.admissionCodexPins.set(id, {
        codexAuthEpoch: this.getCodexAuthEpoch?.() ?? 0,
        codexAccountPin: {},
      })
    } else {
      this.admissionCodexPins.delete(id)
    }
    this.schedule()
  }

  control(id: string, intent: 'PAUSE' | 'STOP') {
    if (intent !== 'PAUSE' && intent !== 'STOP') throw Error('invalid_command')
    this.q.command(id, intent)
    if (this.active?.id === id) this.active.control(intent)
  }

  private async execute(job: Job) {
    let worker: Worker | undefined
    let error = 'source_changed'
    try {
      const { inputs } = job
      const source = this.library.source(inputs.sourceRevisionId)
      const schema = this.library.schema(inputs.schemaRevisionId)
      const currentSchema = parseSavedSchemaDefinition(schema.definition)
      if (source.generation !== inputs.generation || source.sha256 !== inputs.sourceSha256 ||
          source.digest !== inputs.sourceDigest || source.projectId !== inputs.projectId ||
          schema.projectId !== inputs.projectId || !isDeepStrictEqual(currentSchema, inputs.schema) ||
          !currentSchema.recordScope || !supportedOptions(strategyOf(currentSchema.recordScope), inputs.options)) return
      error = 'provider_unavailable'
      const codexPin = this.admissionCodexPins.get(job.id)
      const targetProvider = (inputs.target as { provider?: unknown } | undefined)?.provider
      if (
        targetProvider === 'codex-cli' &&
        codexPin &&
        this.getCodexAuthEpoch &&
        this.getCodexAuthEpoch() !== codexPin.codexAuthEpoch
      ) {
        throw Error('connection_changed')
      }
      const probe = new AbortController()
      this.active = { id: job.id, control: intent => worker ? worker.control(intent) : probe.abort() }
      worker = await this.run(job, source, probe.signal, codexPin)
      const head = this.q.get(job.id)
      if (head.attempt === job.attempt && head.state === 'running' && head.intent !== 'RUN')
        worker.control(head.intent)
      await worker.finished
      error = 'unexpected_exit'
    } catch (reason) {
      if (worker || reason instanceof Error && reason.message === 'save_failed') {
        this.unsaved = true
        error = 'save_failed'
      } else if (reason instanceof Error && preflightErrors.has(reason.message)) error = reason.message
    } finally {
      this.active = undefined
      const current = this.q.get(job.id)
      if (current.state === 'running' && current.attempt === job.attempt && current.epoch === job.epoch)
        this.q.finish(job, current.intent === 'RUN' ? error : undefined)
      const after = this.q.get(job.id)
      if (after.state === 'complete' || after.state === 'stopped' || after.state === 'failed') {
        this.admissionCodexPins.delete(job.id)
      }
    }
  }

  private schedule() {
    if (this.pump || this.closing) return
    this.pump = Promise.resolve().then(async () => {
      try {
        while (!this.closing) {
          const next = this.q.claim()
          if (!next) break
          await this.execute(next)
        }
      } catch {
        this.unsaved = true
      } finally {
        this.pump = undefined
      }
    })
  }

  idle() { return this.pump ?? Promise.resolve() }

  private async pauseForExit() {
    const paused = this.q.write(() => {
      const ids = this.q.db.prepare("SELECT id FROM job WHERE state IN ('queued','running') AND intent='RUN'")
        .all().map(row => String(row.id))
      for (const id of ids) this.q.command(id, 'PAUSE')
      return ids
    })
    if (this.active && paused.includes(this.active.id)) this.active.control('PAUSE')
    await this.idle()
    if (this.unsaved || this.q.db.prepare("SELECT 1 FROM job WHERE state='running'").get()) {
      this.unsaved = false
      throw Error('save_failed')
    }
  }

  drain() {
    return this.closing ??= this.pauseForExit().catch(() => {
      this.reopen()
      throw Error('save_failed')
    })
  }

  reopen() {
    this.closing = undefined
    this.schedule()
  }
}
