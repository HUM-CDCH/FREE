import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { BATCH_EXTRACTION_SELECTION_LIMIT, PILOT_BATCH_SELECTION_LIMIT } from 'extraction/batch'
import { isRecord, parseSavedSchemaDefinition, strategyOf } from 'extraction/schema'
import {
  activeSettings,
  articleSettingsIssues,
  articleSettingsSchema,
  canonicalArticle,
  canonicalUnified,
  sourceBatchReading,
  UNIFIED_CATALOG_DEFAULTS,
  UNIFIED_CATALOG_DEFAULTS_VERSION,
  unifiedCatalogSettingsSchema,
} from 'extraction/extraction-method'
import { validateExecutableDefinition } from './definition.ts'
import type { LiveProgress } from './durable.ts'
import { fingerprint } from './queue.ts'
import { z } from 'zod'
import type { DurableCommandInput, DurableCommandResult, Job, Queue } from './queue.ts'
import type { Library, Source } from './library.ts'
import { pinnedTarget as target, type CodexAccountPin, type ModelConfig, type Target } from './connections.ts'

export type AdmissionPin = {
  initialConfig?: ModelConfig
  readonly codexAuthEpoch: number
  readonly codexAccountPin: CodexAccountPin
}
export type AdmissionCodexPin = AdmissionPin
type Worker = { finished: Promise<void>; control(intent: 'PAUSE' | 'STOP'): void }
type Run = (job: Job, source: Source, signal: AbortSignal, admissionPin?: AdmissionPin) => Promise<Worker>
export type Request = {
  request: string; projectId: string; sourceIds: string[]; schemaId: string
  mode: 'sample' | 'single' | 'batch'; target: Target; catalogConcurrency?: number; startPage?: number | null
}

const request = z.strictObject({
  request: z.uuid(), projectId: z.uuid(), sourceIds: z.array(z.uuid()).min(1), schemaId: z.uuid(),
  mode: z.enum(['sample', 'single', 'batch']), target, catalogConcurrency: z.int().min(1).max(4).default(1),
  startPage: z.int().positive().nullish(),
})
const preflightErrors = new Set([
  'credential_rejected', 'model_not_found', 'incompatible_schema', 'context_exceeded', 'credential_missing', 'keyring_unavailable', 'provider_unavailable', 'connection_changed', 'connection_missing',
  'codex_not_installed', 'codex_update_required', 'codex_corrupted', 'codex_unsupported_target', 'codex_unsafe_path', 'codex_platform_blocked',
])
function options(strategy: 'ARTICLE' | 'CATALOG', startPage?: number | null) {
  return {
    strategy: strategy.toLowerCase(),
    ...activeSettings({}, strategy),
    ...(startPage ? { start_page: startPage } : {}),
  }
}

const MAX_CATALOG_STAGE_RESERVE = Math.max(
  ...Object.values(UNIFIED_CATALOG_DEFAULTS[UNIFIED_CATALOG_DEFAULTS_VERSION].reserves),
)

/** Accept current Desktop admissions, validated advanced method overrides, and historical pins (Catalog v12/v13, Article full source_spans batches, plus display-only start_page). */
export function supportedOptions(
  strategy: 'ARTICLE' | 'CATALOG',
  candidate: unknown,
  targetBounds?: { contextTokens: number; maxTokens: number },
): boolean {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false
  const record = candidate as Record<string, unknown>
  let normalized: Record<string, unknown> = record
  if (Object.hasOwn(record, 'start_page')) {
    const sp = record.start_page
    if (typeof sp !== 'number' || !Number.isSafeInteger(sp) || sp < 1) return false
    const { start_page: _sp, ...rest } = record
    normalized = rest
  }
  const keys = Object.keys(normalized)
  if (strategy === 'CATALOG') {
    if (keys.length !== 2 || normalized.strategy !== 'catalog' || !Object.hasOwn(normalized, 'unified')) {
      return false
    }
    const parsed = unifiedCatalogSettingsSchema.safeParse(normalized.unified)
    if (!parsed.success) return false
    if (parsed.data.entry_version !== 13 && parsed.data.entry_version !== 12) return false
    if (targetBounds) {
      const { contextTokens, maxTokens } = targetBounds
      const out = parsed.data.output_tokens
      const inp = parsed.data.input_tokens
      if (out !== undefined && out > maxTokens) return false
      const effectiveOut = out ?? MAX_CATALOG_STAGE_RESERVE
      if (effectiveOut >= contextTokens) return false
      if (inp !== undefined && inp + effectiveOut > contextTokens) return false
    }
    return true
  }
  if (keys.length !== 2 || normalized.strategy !== 'article' || !Object.hasOwn(normalized, 'article')) {
    return false
  }
  const parsed = articleSettingsSchema.safeParse(normalized.article)
  if (!parsed.success || articleSettingsIssues(parsed.data).length > 0) return false
  const art = parsed.data
  return (
    sourceBatchReading(art) === 'source_spans' &&
    art.reading === 'source_spans' &&
    art.document_overflow === 'batches' &&
    (art.batches_version === undefined || art.batches_version === 2)
  )
}

export function computeBatchSelectionDigest(params: {
  projectId: string
  schemaRevisionId: string
  strategy: 'ARTICLE' | 'CATALOG'
  sourceRevisionIds: readonly string[]
  options: unknown
  targetId: string
  startPage: number | null
  catalogConcurrency: number
}): string {
  return fingerprint({
    projectId: params.projectId,
    schemaRevisionId: params.schemaRevisionId,
    strategy: params.strategy,
    sourceRevisionIds: [...params.sourceRevisionIds].sort(),
    options: params.options,
    targetId: params.targetId,
    startPage: params.startPage,
    catalogConcurrency: params.catalogConcurrency,
  })
}

export function buildValidatedOptions(
  strategy: 'ARTICLE' | 'CATALOG',
  existingOptions: unknown,
  methodSettings: unknown,
  startPage: number | null,
  targetBounds: { contextTokens: number; maxTokens: number },
): Record<string, unknown> {
  let base: Record<string, unknown>
  if (methodSettings === undefined) {
    if (isRecord(existingOptions)) {
      const { start_page: _oldSp, ...rest } = existingOptions
      base = supportedOptions(strategy, rest) ? rest : options(strategy)
    } else {
      base = options(strategy)
    }
  } else {
    if (!isRecord(methodSettings)) throw Error('selection_invalid')
    const hasStrategyKey = Object.hasOwn(methodSettings, 'unified') || Object.hasOwn(methodSettings, 'article')
    if (!hasStrategyKey) {
      // Allow lightweight callers that only supply local start_page / catalogConcurrency in method.settings.
      const unknownKeys = Object.keys(methodSettings).filter(
        k => k !== 'start_page' && k !== 'catalogConcurrency',
      )
      if (unknownKeys.length > 0) throw Error('selection_invalid')
      if (isRecord(existingOptions)) {
        const { start_page: _oldSp, ...rest } = existingOptions
        base = supportedOptions(strategy, rest) ? rest : options(strategy)
      } else {
        base = options(strategy)
      }
    } else if (strategy === 'CATALOG') {
      if (!isRecord(methodSettings.unified)) throw Error('selection_invalid')
      const rawUnified = methodSettings.unified
      const parsed = unifiedCatalogSettingsSchema.safeParse({
        ...rawUnified,
        entry_version: rawUnified.entry_version ?? 13,
      })
      if (!parsed.success) throw Error('selection_invalid')
      base = { strategy: 'catalog', unified: canonicalUnified(parsed.data) }
    } else {
      if (!isRecord(methodSettings.article)) throw Error('selection_invalid')
      const parsed = articleSettingsSchema.safeParse(methodSettings.article)
      if (!parsed.success || articleSettingsIssues(parsed.data).length > 0) {
        throw Error('selection_invalid')
      }
      const art = parsed.data
      const reading = art.reading ?? sourceBatchReading(art)
      base = {
        strategy: 'article',
        article: canonicalArticle({
          ...art,
          reading,
          document_overflow: art.document_overflow ?? 'batches',
          batches_version: art.batches_version ?? (reading === 'source_spans' ? 2 : undefined),
        }),
      }
    }
  }
  const finalOptions: Record<string, unknown> = {
    ...base,
    ...(startPage !== null ? { start_page: startPage } : {}),
  }
  if (!supportedOptions(strategy, finalOptions, targetBounds)) throw Error('selection_invalid')
  return finalOptions
}

export class Engine {
  private readonly q: Queue
  private readonly library: Library
  private readonly run: Run
  private readonly getCodexAuthEpoch?: () => number
  private readonly snapshotConnection?: (target: Target) => ModelConfig | undefined
  private readonly admissionPins = new Map<string, AdmissionPin>()
  private readonly liveProgress = new Map<string, LiveProgress>()
  private pump?: Promise<void>
  private closing?: Promise<void>
  private executing?: { id: string; projectId: string; documentId?: string; sourceRevisionId: string }
  private active?: { id: string; projectId: string; documentId?: string; sourceRevisionId: string; control: Worker['control'] }
  private unsaved = false

  constructor(
    q: Queue,
    library: Library,
    run: Run,
    getCodexAuthEpoch?: () => number,
    snapshotConnection?: (target: Target) => ModelConfig | undefined,
  ) {
    this.q = q
    this.library = library
    this.run = run
    this.getCodexAuthEpoch = getCodexAuthEpoch
    this.snapshotConnection = snapshotConnection
  }

  get activeAdmissionPinCount(): number {
    return this.admissionPins.size
  }

  isDocumentActive(documentId: string): boolean {
    for (const current of [this.executing, this.active]) {
      if (!current) continue
      if (current.documentId === documentId) return true
      if (!current.documentId) {
        const rev = this.q.db
          .prepare('SELECT documentId FROM source_revision WHERE id=?')
          .get(current.sourceRevisionId)
        if (rev && String(rev.documentId) === documentId) return true
      }
    }
    return false
  }

  isProjectActive(projectId: string): boolean {
    return this.executing?.projectId === projectId || this.active?.projectId === projectId
  }

  private buildAdmissionPin(
    pinned: Target | undefined,
    explicitConfig?: ModelConfig,
    codexAccountFingerprint?: string,
  ): AdmissionPin {
    const snap = explicitConfig ?? (
      pinned && pinned.credential !== 'remembered' ? this.snapshotConnection?.(pinned) : undefined
    )
    const initialConfig = snap && pinned && (pinned.credential === 'none' || snap.apiKey !== undefined) ? snap : undefined
    return {
      ...(initialConfig ? { initialConfig } : {}),
      codexAuthEpoch: this.getCodexAuthEpoch?.() ?? 0,
      codexAccountPin: codexAccountFingerprint ? { fingerprint: codexAccountFingerprint } : {},
    }
  }

  pruneAdmissionPins() {
    for (const id of this.admissionPins.keys()) {
      const row = this.q.db.prepare('SELECT state FROM job WHERE id=?').get(id)
      if (!row || (row.state !== 'queued' && row.state !== 'running')) {
        this.admissionPins.delete(id)
      }
    }
  }

  evictConnectionPins(connectionId: string) {
    for (const id of this.admissionPins.keys()) {
      const row = this.q.db.prepare(
        "SELECT j.state, json_extract(s.inputs, '$.target.id') AS targetId FROM job j LEFT JOIN selection s ON s.job=j.id AND s.id=j.selection WHERE j.id=?",
      ).get(id)
      if (!row || (row.state !== 'queued' && row.state !== 'running') || row.targetId === connectionId) {
        this.admissionPins.delete(id)
      }
    }
  }

  admit(input: Request, initialConfig?: ModelConfig, codexAccountFingerprint?: string): Job[] {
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
    if (mode === 'batch' && sourceIds.length > BATCH_EXTRACTION_SELECTION_LIMIT) {
      throw Error('invalid_batch_selection')
    }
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
    const startPage = checked.data.startPage ?? null
    const batchOptions = options(strategy, startPage)
    const batchConcurrency = strategy === 'CATALOG' ? checked.data.catalogConcurrency : 1
    const inputs = sourceIds.map(sourceRevisionId => {
      const source = current.get(sourceRevisionId)
      if (!source) throw Error('source_missing')
      return {
        projectId, sourceRevisionId, documentId: source.documentId, sourceName: source.name,
        sourceSha256: source.sha256, sourceDigest: source.digest, generation: source.generation,
        incompletePages: source.info.incompletePages ?? [], schemaRevisionId: schemaId, schema,
        selectionId: randomUUID(), target, model: target.model, options: batchOptions, strategy,
        catalogConcurrency: batchConcurrency, mode, requestDigest: digest,
        replayKeyVersion: 2,
        ...(startPage !== null ? { startPage } : {}),
        ...(batchId && { batchId }),
      }
    })
    const jobs = this.q.write(() => {
      const created = inputs.map((selection, i) => this.q.admit(keys[i]!, selection))
      if (
        batchId &&
        this.q.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='batch_extraction'").get()
      ) {
        const selectionDigest = computeBatchSelectionDigest({
          projectId,
          schemaRevisionId: schemaId,
          strategy,
          sourceRevisionIds: sourceIds,
          options: batchOptions,
          targetId: target.id,
          startPage,
          catalogConcurrency: batchConcurrency,
        })
        const createdAt = created[0]?.createdAt ?? new Date().toISOString()
        this.q.db.prepare(`
          INSERT INTO batch_extraction(id,projectId,schemaRevisionId,strategy,trial,selectionDigest,createdAt)
          VALUES(?,?,?,?,?,?,?)
        `).run(batchId, projectId, schemaId, strategy, mode === 'sample' || !revision.approved ? 1 : 0, selectionDigest, createdAt)
        const insertMember = this.q.db.prepare(`
          INSERT INTO batch_extraction_member(batchId,ordinal,extractionId,sourceDocumentId,sourceRevisionId)
          VALUES(?,?,?,?,?)
        `)
        for (let i = 0; i < created.length; i++) {
          const inp = inputs[i]!
          insertMember.run(batchId, i, created[i]!.id, inp.documentId, inp.sourceRevisionId)
        }
      }
      return created
    })
    this.pruneAdmissionPins()
    const pin = this.buildAdmissionPin(target, initialConfig, codexAccountFingerprint)
    for (const job of jobs) this.admissionPins.set(job.id, pin)
    this.schedule()
    return jobs
  }

  admitBatch(
    input: {
      batchId: string
      projectId: string
      schemaRevisionId: string
      strategy: 'ARTICLE' | 'CATALOG'
      trial: boolean
      selectionDigest: string
      createdAt: string
      target: Target
      options: Record<string, unknown>
      startPage: number | null
      catalogConcurrency: number
      schema: ReturnType<typeof validateExecutableDefinition>
      members: ReadonlyArray<{
        sourceDocumentId: string
        sourceRevisionId: string
        sourceName: string
        sourceSha256: string
        sourceDigest: string
        generation: string
        incompletePages: number[]
      }>
    },
    initialConfig?: ModelConfig,
    codexAccountFingerprint?: string,
  ): Job[] {
    if (this.closing) throw Error('draining')
    const mode = input.trial ? 'sample' : 'batch'
    const jobs = this.q.write(() => {
      const placeholders = input.members.map(() => '?').join(',')
      const busy = this.q.db
        .prepare(
          `SELECT 1 FROM job WHERE source IN (${placeholders}) AND state NOT IN ('complete','stopped') LIMIT 1`,
        )
        .get(...input.members.map(m => m.sourceRevisionId))
      if (busy) throw Error('document_busy')
      const created = input.members.map((member, i) => {
        const key = i ? `${input.batchId}/${i}` : input.batchId
        return this.q.admit(key, {
          projectId: input.projectId,
          sourceRevisionId: member.sourceRevisionId,
          documentId: member.sourceDocumentId,
          sourceName: member.sourceName,
          sourceSha256: member.sourceSha256,
          sourceDigest: member.sourceDigest,
          generation: member.generation,
          incompletePages: member.incompletePages,
          schemaRevisionId: input.schemaRevisionId,
          schema: input.schema,
          selectionId: randomUUID(),
          target: input.target,
          model: input.target.model,
          options: input.options,
          strategy: input.strategy,
          catalogConcurrency: input.catalogConcurrency,
          mode,
          requestDigest: input.selectionDigest,
          replayKeyVersion: 2,
          batchId: input.batchId,
          ...(input.startPage !== null ? { startPage: input.startPage } : {}),
        })
      })
      this.q.db.prepare(`
        INSERT INTO batch_extraction(id,projectId,schemaRevisionId,strategy,trial,selectionDigest,createdAt)
        VALUES(?,?,?,?,?,?,?)
      `).run(
        input.batchId,
        input.projectId,
        input.schemaRevisionId,
        input.strategy,
        input.trial ? 1 : 0,
        input.selectionDigest,
        input.createdAt,
      )
      const insertMember = this.q.db.prepare(`
        INSERT INTO batch_extraction_member(batchId,ordinal,extractionId,sourceDocumentId,sourceRevisionId)
        VALUES(?,?,?,?,?)
      `)
      for (let i = 0; i < created.length; i++) {
        const member = input.members[i]!
        insertMember.run(input.batchId, i, created[i]!.id, member.sourceDocumentId, member.sourceRevisionId)
      }
      return created
    })
    this.pruneAdmissionPins()
    const pin = this.buildAdmissionPin(input.target, initialConfig, codexAccountFingerprint)
    for (const job of jobs) this.admissionPins.set(job.id, pin)
    this.schedule()
    return jobs
  }

  resume(id: string, confirmedUnknown: boolean, change?: Target, initialConfig?: ModelConfig) {
    if (this.closing) throw Error('draining')
    if (confirmedUnknown !== true && this.q.unknown(id).length) throw Error('unknown_call')
    const replacement = target.optional().safeParse(change)
    if (!replacement.success) throw Error('invalid_connection')
    const existing = this.q.get(id)
    this.q.resume(id, replacement.data && {
      ...existing.inputs, target: replacement.data, model: replacement.data.model, selectionId: randomUUID(),
    }, confirmedUnknown === true)
    const effectiveTarget = replacement.data ?? (target.safeParse(existing.inputs.target).data)
    this.pruneAdmissionPins()
    this.admissionPins.set(id, this.buildAdmissionPin(effectiveTarget, initialConfig))
    this.schedule()
  }

  control(id: string, intent: 'PAUSE' | 'STOP') {
    if (intent !== 'PAUSE' && intent !== 'STOP') throw Error('invalid_command')
    this.q.command(id, intent)
    const current = this.q.get(id)
    if (current.state !== 'queued' && current.state !== 'running') {
      this.admissionPins.delete(id)
    }
    if (this.active?.id === id) this.active.control(intent)
  }

  durableCommand(
    id: string,
    cmd: DurableCommandInput,
    opts?: {
      confirmedUnknown?: boolean
      effectiveTarget?: Target
      initialConfig?: ModelConfig
    },
  ): DurableCommandResult {
    if (this.closing && (cmd.action === 'resume' || cmd.action === 'retry')) throw Error('draining')
    const outcome = this.q.durableCommand(id, cmd, {
      clearUnknown: opts?.confirmedUnknown === true,
      hasUnknown: () => this.q.unknown(id).length > 0,
    })
    if (!outcome.replayed) {
      if (outcome.signalWorker && this.active?.id === id) {
        this.active.control(outcome.signalWorker)
      }
      if (outcome.schedule) {
        this.pruneAdmissionPins()
        const head = this.q.get(id)
        const effectiveTarget = opts?.effectiveTarget ?? target.safeParse(head.inputs.target).data
        this.admissionPins.set(id, this.buildAdmissionPin(effectiveTarget, opts?.initialConfig))
        this.schedule()
      } else {
        const current = this.q.get(id)
        if (current.state !== 'queued' && current.state !== 'running') {
          this.admissionPins.delete(id)
        }
      }
    }
    return outcome.response
  }

  saveSelection(
    id: string,
    input: {
      expectedVersion: number
      schemaRevisionId: string
      target?: Target
      methodSettings?: unknown
      startPage?: number | null
      catalogConcurrency?: number
    },
  ): { selectionId: string; controlVersion: number } {
    if (this.closing) throw Error('draining')
    let existing: Job
    try {
      existing = this.q.get(id)
    } catch {
      throw Error('unknown_extraction')
    }
    let revision: ReturnType<Library['schema']>
    try {
      revision = this.library.schema(input.schemaRevisionId)
    } catch {
      throw Error('unknown_schema')
    }
    if (revision.projectId !== existing.inputs.projectId) throw Error('selection_invalid')
    const schema = validateExecutableDefinition(revision.definition)
    const strategy = strategyOf(schema.recordScope)
    if (strategy !== existing.inputs.strategy) throw Error('selection_invalid')
    const effectiveTarget = input.target ?? target.parse(existing.inputs.target)
    const nextStartPage =
      input.startPage !== undefined
        ? input.startPage
        : typeof existing.inputs.startPage === 'number'
          ? existing.inputs.startPage
          : null
    const nextConcurrency =
      strategy === 'CATALOG'
        ? (input.catalogConcurrency ?? (Number(existing.inputs.catalogConcurrency) || 1))
        : 1
    const nextOptions = buildValidatedOptions(
      strategy,
      existing.inputs.options,
      input.methodSettings,
      nextStartPage,
      effectiveTarget,
    )
    const nextInputs = {
      ...existing.inputs,
      schemaRevisionId: revision.id,
      schema,
      selectionId: randomUUID(),
      target: effectiveTarget,
      model: effectiveTarget.model,
      options: nextOptions,
      catalogConcurrency: nextConcurrency,
      replayKeyVersion: 2,
      ...(nextStartPage !== null ? { startPage: nextStartPage } : {}),
    }
    if (nextStartPage === null) delete (nextInputs as Record<string, unknown>).startPage
    const res = this.q.stageSelection(id, input.expectedVersion, nextInputs)
    if (res.signalWorker && this.active?.id === id) {
      this.active.control(res.signalWorker)
    }
    return { selectionId: res.selectionId, controlVersion: res.controlVersion }
  }

  adoptSelection(
    id: string,
    input: { expectedVersion: number; selectionId: string; reprocessValueIds: readonly string[] },
  ): { selectionId: string; controlVersion: number } {
    if (this.closing) throw Error('draining')
    return this.q.adoptSelection(id, input.expectedVersion, input.selectionId, input.reprocessValueIds)
  }

  setLiveProgress(id: string, progress: LiveProgress | undefined) {
    if (progress) this.liveProgress.set(id, progress)
    else this.liveProgress.delete(id)
  }

  getLiveProgress(id: string): LiveProgress | undefined {
    return this.liveProgress.get(id)
  }

  private async execute(job: Job) {
    let worker: Worker | undefined
    let error = 'source_changed'
    const initialDocId = typeof job.inputs.documentId === 'string' ? job.inputs.documentId : undefined
    this.executing = {
      id: job.id,
      projectId: job.inputs.projectId,
      documentId: initialDocId,
      sourceRevisionId: job.inputs.sourceRevisionId,
    }
    try {
      const { inputs } = job
      const source = this.library.source(inputs.sourceRevisionId)
      this.executing = {
        id: job.id,
        projectId: inputs.projectId,
        documentId: source.documentId,
        sourceRevisionId: inputs.sourceRevisionId,
      }
      const schema = this.library.schema(inputs.schemaRevisionId)
      const currentSchema = parseSavedSchemaDefinition(schema.definition)
      const targetPin = target.safeParse(inputs.target).data
      if (source.generation !== inputs.generation || source.sha256 !== inputs.sourceSha256 ||
          source.digest !== inputs.sourceDigest || source.projectId !== inputs.projectId ||
          schema.projectId !== inputs.projectId || !isDeepStrictEqual(currentSchema, inputs.schema) ||
          !currentSchema.recordScope || !supportedOptions(strategyOf(currentSchema.recordScope), inputs.options, targetPin)) return
      error = 'provider_unavailable'
      const admissionPin = this.admissionPins.get(job.id)
      const targetProvider = (inputs.target as { provider?: unknown } | undefined)?.provider
      if (
        targetProvider === 'codex-cli' &&
        admissionPin &&
        this.getCodexAuthEpoch &&
        this.getCodexAuthEpoch() !== admissionPin.codexAuthEpoch
      ) {
        throw Error('connection_changed')
      }
      const probe = new AbortController()
      this.active = {
        id: job.id,
        projectId: inputs.projectId,
        documentId: source.documentId,
        sourceRevisionId: inputs.sourceRevisionId,
        control: intent => worker ? worker.control(intent) : probe.abort(),
      }
      worker = await this.run(job, source, probe.signal, admissionPin)
      const head = this.q.db.prepare('SELECT state, attempt, intent FROM job WHERE id=?').get(job.id)
      if (head && head.attempt === job.attempt && head.state === 'running' && (head.intent === 'PAUSE' || head.intent === 'STOP')) {
        worker.control(head.intent)
      }
      await worker.finished
      error = 'unexpected_exit'
    } catch (reason) {
      if (worker || reason instanceof Error && reason.message === 'save_failed') {
        this.unsaved = true
        error = 'save_failed'
      } else if (reason instanceof Error && preflightErrors.has(reason.message)) error = reason.message
    } finally {
      this.active = undefined
      this.liveProgress.delete(job.id)
      try {
        const current = this.q.db.prepare('SELECT state, attempt, epoch, intent FROM job WHERE id=?').get(job.id)
        if (current && current.state === 'running' && current.attempt === job.attempt && Number(current.epoch) === job.epoch) {
          this.q.finish(job, current.intent === 'RUN' ? error : undefined)
        }
        const after = this.q.db.prepare('SELECT state FROM job WHERE id=?').get(job.id)
        if (!after || (after.state !== 'queued' && after.state !== 'running')) {
          this.admissionPins.delete(job.id)
        }
      } catch {
        this.admissionPins.delete(job.id)
        this.unsaved = true
      } finally {
        this.executing = undefined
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
          try {
            await this.execute(next)
          } catch {
            this.unsaved = true
          }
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
    try {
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
    } finally {
      this.pruneAdmissionPins()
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
