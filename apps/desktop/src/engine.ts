import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { BATCH_EXTRACTION_SELECTION_LIMIT, PILOT_BATCH_SELECTION_LIMIT } from 'extraction/batch'
import { hasCalculation, isRecord, parseSavedSchemaDefinition, strategyOf, type SchemaDefinition } from 'extraction/schema'
import {
  activeSettings,
  articleSettingsIssues,
  articleSettingsSchema,
  canonicalArticle,
  canonicalUnified,
  REFERENCE_ARTICLE,
  sourceBatchReading,
  supportsDeclaredCalculations,
  UNIFIED_CATALOG_DEFAULTS,
  UNIFIED_CATALOG_DEFAULTS_VERSION,
  unifiedCatalogSettingsSchema,
} from 'extraction/extraction-method'
import { usesNuextractProtocol } from '../../studio/shared/modelConfig.contract.ts'
import { providerDescriptors } from '../../studio/shared/providerCatalog.ts'
import { supportsDesktopArticlePins } from './article-pins.ts'
import { validateExecutableDefinition } from './definition.ts'
import type { LiveProgress } from './durable.ts'
import { fingerprint } from './queue.ts'
import { z } from 'zod'
import type { DurableCommandInput, DurableCommandResult, Job, Queue, ResumeRollback } from './queue.ts'
import { hasIncompletePages, type Library, type Source } from './library.ts'
import {
  assertReasoningTarget,
  credentialFingerprint,
  normalizeLegacyTarget,
  pinnedTarget as target,
  type ClaudeAccountPin,
  type CodexAccountPin,
  type ModelConfig,
  type Target,
} from './connections.ts'
import { computeBatchSelectionDigest } from './batch-identity.ts'
export { computeBatchSelectionDigest, type BatchTargetDigestIdentity } from './batch-identity.ts'

export type AdmissionPin = {
  initialConfig?: ModelConfig
  reasoningConfig?: ModelConfig
  initialFingerprint?: string
  reasoningFingerprint?: string
  invalidated?: boolean
  /** P4R8-7: Rollback metadata for resumed jobs so preflight rejection preserves unknown outcomes & prior selection. */
  resumeRollback?: ResumeRollback
  readonly codexAuthEpoch: number
  readonly codexAccountPin: CodexAccountPin
  readonly claudeAuthEpoch: number
  readonly claudeAccountPin: ClaudeAccountPin
}
export type AdmissionCodexPin = AdmissionPin
type Worker = { finished: Promise<void>; control(intent: 'PAUSE' | 'STOP'): void }
type Run = (job: Job, source: Source, signal: AbortSignal, admissionPin?: AdmissionPin) => Promise<Worker>
export type Request = {
  request: string; projectId: string; sourceIds: string[]; schemaId: string
  mode: 'sample' | 'single' | 'batch'; target: Target; reasoningTarget?: Target; catalogConcurrency?: number; startPage?: number | null
  methodSettings?: unknown
  restart?: { extractionId: string; expectedVersion: number }
}

const request = z.strictObject({
  request: z.uuid(), projectId: z.uuid(), sourceIds: z.array(z.uuid()).min(1), schemaId: z.uuid(),
  mode: z.enum(['sample', 'single', 'batch']), target, reasoningTarget: target.optional(),
  catalogConcurrency: z.int().min(1).max(4).default(1),
  startPage: z.int().positive().nullish(),
  methodSettings: z.unknown().optional(),
  restart: z.strictObject({ extractionId: z.uuid(), expectedVersion: z.int().nonnegative() }).optional(),
})
// Bind the field protocol to the selection, separately from the public destination and batch identity.
// Earlier NuExtract jobs used generic JSON. A Reasoning-only edit must not re-buy their Fields.
function fieldSelection<T extends { target: Target }>(selection: T, previous?: Job['inputs']) {
  const { target } = selection
  const next: T & { nuExtractVersion?: 1 } = { ...selection }
  const legacy = previous && !previous.nuExtractVersion && isDeepStrictEqual(normalizeLegacyTarget(previous.target), target)
  if (!legacy && usesNuextractProtocol(providerDescriptors[target.provider], target.model)) next.nuExtractVersion = 1
  else delete next.nuExtractVersion
  return next
}

const preflightErrors = new Set([
  'source_incomplete', 'reasoning_model_required',
  'credential_rejected', 'model_not_found', 'incompatible_schema', 'context_exceeded', 'credential_missing', 'keyring_unavailable', 'provider_unavailable', 'connection_changed', 'connection_missing',
  'codex_not_installed', 'codex_update_required', 'codex_corrupted', 'codex_unsupported_target', 'codex_unsafe_path', 'codex_platform_blocked',
  'claude_not_installed',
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

/** Accept current Desktop admissions, validated advanced method overrides, and historical pins (Catalog v12/v13, Article with or without source spans, plus display-only start_page). */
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
  const reading = sourceBatchReading(art)
  return art.reading === reading && art.document_overflow === 'batches' &&
    supportsDesktopArticlePins(art) && (reading !== undefined || (art.batches_version === undefined && art.row_blocks === undefined))
}

function effectiveTargetBounds(
  fieldsTarget: Target,
  reasoningTarget?: Target,
): { contextTokens: number; maxTokens: number } {
  assertReasoningTarget(reasoningTarget ?? fieldsTarget)
  if (!reasoningTarget) return fieldsTarget
  return {
    contextTokens: Math.min(fieldsTarget.contextTokens, reasoningTarget.contextTokens),
    maxTokens: Math.min(fieldsTarget.maxTokens, reasoningTarget.maxTokens),
  }
}

export function checkCalculationReader(schema: SchemaDefinition, options: Record<string, unknown>) {
  if (schema.schemaNodes.some(hasCalculation) && !supportsDeclaredCalculations(options.article)) {
    throw Error('invalid_extraction_method')
  }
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
      const prevUnified =
        isRecord(existingOptions) && isRecord(existingOptions.unified) ? existingOptions.unified : null
      const prevEntryVersion =
        prevUnified && typeof prevUnified.entry_version === 'number' ? prevUnified.entry_version : undefined
      const entryVersion = rawUnified.entry_version ?? prevEntryVersion ?? 13
      const parsed = unifiedCatalogSettingsSchema.safeParse({
        ...rawUnified,
        entry_version: entryVersion,
        document_links: prevUnified && entryVersion === prevEntryVersion
          ? prevUnified.document_links : entryVersion === 13 ? 'lexical' : undefined,
      })
      if (!parsed.success) throw Error('selection_invalid')
      const nextCanonical = canonicalUnified(parsed.data)
      const prevParsed = prevUnified ? unifiedCatalogSettingsSchema.safeParse(prevUnified) : null
      if (prevUnified && prevParsed?.success && isDeepStrictEqual(nextCanonical, canonicalUnified(prevParsed.data))) {
        base = { strategy: 'catalog', unified: structuredClone(prevUnified) }
      } else {
        base = { strategy: 'catalog', unified: nextCanonical }
      }
    } else {
      if (!isRecord(methodSettings.article)) throw Error('selection_invalid')
      const parsed = articleSettingsSchema.safeParse(methodSettings.article)
      if (!parsed.success || articleSettingsIssues(parsed.data).length > 0 || !supportsDesktopArticlePins(parsed.data)) {
        throw Error('selection_invalid')
      }
      const art = parsed.data
      const reading = sourceBatchReading(art)
      const nextOverflow = art.document_overflow ?? 'batches'
      // Preserve omitted defaults and execution pins on unchanged selections. The exact
      // representation is part of the v2/v3 replay binding, even on reasoning-only edits.
      const prevArticle =
        isRecord(existingOptions) && isRecord(existingOptions.article) ? existingOptions.article : null
      const prevParsed = prevArticle ? articleSettingsSchema.safeParse(prevArticle) : null
      const prior = prevParsed?.success ? prevParsed.data : null
      const sameReader = prior && (prior.reading ?? sourceBatchReading(prior)) === reading &&
        (prior.document_overflow ?? 'batches') === nextOverflow
      // The editor can submit today's defaults even for a sparse historical selection.
      // Only a new reader gets today's pins.
      const pins = sameReader ? prior : REFERENCE_ARTICLE
      const nextCanonical = canonicalArticle({
        ...art,
        reading,
        document_overflow: nextOverflow,
        batches_version: reading ? pins.batches_version : undefined,
        row_blocks: reading ? pins.row_blocks : undefined,
        // Splitting object fields belongs to the document budget policy.
        // Changing the source reader alone leaves that historical choice intact.
        object_batches: prior ? prior.object_batches : REFERENCE_ARTICLE.object_batches,
      })
      const prevCanonical = prior && canonicalArticle(prior)
      if (prevArticle && prevCanonical && isDeepStrictEqual(nextCanonical, prevCanonical)) {
        base = { strategy: 'article', article: structuredClone(prevArticle) }
      } else {
        base = { strategy: 'article', article: nextCanonical }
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
  private readonly getClaudeAuthEpoch?: () => number
  private readonly admissionPins = new Map<string, AdmissionPin>()
  private readonly liveProgress = new Map<string, LiveProgress>()
  private pump?: Promise<void>
  private currentExecution?: Promise<void>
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
    getClaudeAuthEpoch?: () => number,
  ) {
    this.q = q
    this.library = library
    this.run = run
    this.getCodexAuthEpoch = getCodexAuthEpoch
    this.snapshotConnection = snapshotConnection
    this.getClaudeAuthEpoch = getClaudeAuthEpoch
  }

  get activeAdmissionPinCount(): number {
    let count = 0
    for (const pin of this.admissionPins.values()) {
      if (!pin.invalidated) count += 1
    }
    return count
  }

  get invalidatedAdmissionPinCount(): number {
    let count = 0
    for (const pin of this.admissionPins.values()) {
      if (pin.invalidated) count += 1
    }
    return count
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
    reasoningPinned?: Target | undefined,
    explicitReasoningConfig?: ModelConfig,
    claudeAccountFingerprint?: string,
    overrides?: {
      codexAuthEpoch?: number
      claudeAuthEpoch?: number
      codexAccountPin?: CodexAccountPin
      claudeAccountPin?: ClaudeAccountPin
    },
  ): AdmissionPin {
    const snap = explicitConfig ?? (
      pinned && pinned.credential !== 'remembered' ? this.snapshotConnection?.(pinned) : undefined
    )
    const initialConfig = snap && pinned && (pinned.credential === 'none' || snap.apiKey !== undefined) ? snap : undefined
    const rSnap = explicitReasoningConfig ?? (
      reasoningPinned && reasoningPinned.credential !== 'remembered' ? this.snapshotConnection?.(reasoningPinned) : undefined
    )
    const reasoningConfig =
      rSnap && reasoningPinned && (reasoningPinned.credential === 'none' || rSnap.apiKey !== undefined) ? rSnap : undefined
    return {
      ...(initialConfig ? { initialConfig, initialFingerprint: credentialFingerprint(initialConfig) } : {}),
      ...(reasoningConfig ? { reasoningConfig, reasoningFingerprint: credentialFingerprint(reasoningConfig) } : {}),
      codexAuthEpoch: overrides?.codexAuthEpoch ?? this.getCodexAuthEpoch?.() ?? 0,
      codexAccountPin:
        overrides?.codexAccountPin ?? (codexAccountFingerprint ? { fingerprint: codexAccountFingerprint } : {}),
      claudeAuthEpoch: overrides?.claudeAuthEpoch ?? this.getClaudeAuthEpoch?.() ?? 0,
      claudeAccountPin:
        overrides?.claudeAccountPin ?? (claudeAccountFingerprint ? { fingerprint: claudeAccountFingerprint } : {}),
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

  /**
   * Marks admission pins for queued/running jobs referencing `connectionId` as invalidated
   * WITHOUT deleting the pin entry (P4-2), so replacing an active connection's credential or URL
   * can NEVER silently transfer queued jobs to the replacement account or drop the peer role's pins.
   * Terminal/non-active pins are pruned immediately.
   */
  invalidateConnectionPins(connectionId: string) {
    for (const [id, pin] of this.admissionPins.entries()) {
      const row = this.q.db.prepare(
        "SELECT j.state, json_extract(s.inputs, '$.target.id') AS targetId, json_extract(s.inputs, '$.reasoningTarget.id') AS reasoningTargetId FROM job j LEFT JOIN selection s ON s.job=j.id AND s.id=j.selection WHERE j.id=?",
      ).get(id)
      if (!row || (row.state !== 'queued' && row.state !== 'running')) {
        this.admissionPins.delete(id)
      } else if (row.targetId === connectionId || row.reasoningTargetId === connectionId) {
        // Mutate in place so BOTH already-running workers (holding this reference) and queued jobs
        // immediately observe `invalidated = true`, while dropping raw key copies from memory.
        pin.invalidated = true
        delete pin.initialConfig
        delete pin.reasoningConfig
      }
    }
  }

  /**
   * Invalidates queued/running pins for a forgotten/removed connection (P4R2-2) instead of deleting
   * them, so queued jobs retain their invalidated tombstone and peer-role protections while raw
   * secret key copies are purged from memory immediately.
   */
  evictConnectionPins(connectionId: string) {
    this.invalidateConnectionPins(connectionId)
  }

  admit(
    input: Request,
    initialConfig?: ModelConfig,
    codexAccountFingerprint?: string,
    reasoningConfig?: ModelConfig,
    claudeAccountFingerprint?: string,
    epochs?: { codexAuthEpoch?: number; claudeAuthEpoch?: number },
  ): Job[] {
    if (this.closing) throw Error('draining')
    const checked = request.safeParse(input)
    if (!checked.success) throw Error('invalid_request')
    const { request: id, projectId, sourceIds, schemaId, target, reasoningTarget: rawReasoning, mode } = checked.data
    const distinctReasoning = rawReasoning && !isDeepStrictEqual(rawReasoning, target) ? rawReasoning : undefined
    const restart = checked.data.restart
    if (restart && mode !== 'single') throw Error('invalid_request')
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
    const bounds = effectiveTargetBounds(target, distinctReasoning)
    const batchOptions =
      checked.data.methodSettings !== undefined
        ? buildValidatedOptions(strategy, undefined, checked.data.methodSettings, startPage, bounds)
        : options(strategy, startPage)
    checkCalculationReader(schema, batchOptions)
    const batchConcurrency = strategy === 'CATALOG' ? checked.data.catalogConcurrency : 1
    // Always stamp replayKeyVersion 3 on all new selections (shared and dual) so switching
    // between shared and distinct role targets never invalidates the untouched role (P4-16).
    const replayKeyVersion = 3
    const inputs = sourceIds.map(sourceRevisionId => {
      const source = current.get(sourceRevisionId)
      if (!source) throw Error('source_missing')
      if (hasIncompletePages(source.info.incompletePages)) throw Error('source_incomplete')
      return fieldSelection({
        projectId, sourceRevisionId, documentId: source.documentId, sourceName: source.name,
        sourceSha256: source.sha256, sourceDigest: source.digest, generation: source.generation,
        incompletePages: source.info.incompletePages ?? [], schemaRevisionId: schemaId, schema,
        selectionId: randomUUID(), target,
        ...(distinctReasoning ? { reasoningTarget: distinctReasoning } : {}),
        model: target.model, options: batchOptions, strategy,
        catalogConcurrency: batchConcurrency, mode, requestDigest: digest,
        replayKeyVersion,
        ...(startPage !== null ? { startPage } : {}),
        ...(batchId && { batchId }),
      })
    })
    const jobs = this.q.write(() => {
      if (restart) {
        const previous = this.q.get(restart.extractionId)
        if (previous.inputs.projectId !== projectId || previous.inputs.sourceRevisionId !== sourceIds[0] ||
            previous.controlVersion !== restart.expectedVersion || previous.pendingResume || previous.intent === 'STOP' ||
            !['paused', 'interrupted', 'failed'].includes(previous.state)) throw Error('control_conflict')
        if (previous.pendingSelection) throw Error('selection_pending')
        // One SQLite write. A newer open job, failed insert or any other
        // admission refusal rolls back the Stop and its receipt as well.
        this.q.durableCommand(previous.id, { id, action: 'stop', expectedVersion: restart.expectedVersion })
      }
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
          target,
          ...(distinctReasoning ? { reasoningTarget: distinctReasoning } : {}),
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
    const basePin = this.buildAdmissionPin(
      target,
      initialConfig,
      codexAccountFingerprint,
      distinctReasoning,
      reasoningConfig,
      claudeAccountFingerprint,
      epochs,
    )
    for (const job of jobs) this.admissionPins.set(job.id, basePin)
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
      reasoningTarget?: Target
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
    reasoningConfig?: ModelConfig,
    claudeAccountFingerprint?: string,
    epochs?: { codexAuthEpoch?: number; claudeAuthEpoch?: number },
  ): Job[] {
    if (this.closing) throw Error('draining')
    const distinctReasoning =
      input.reasoningTarget && !isDeepStrictEqual(input.reasoningTarget, input.target)
        ? input.reasoningTarget
        : undefined
    assertReasoningTarget(distinctReasoning ?? input.target)
    if (input.members.some(member => hasIncompletePages(member.incompletePages))) throw Error('source_incomplete')
    const mode = input.trial ? 'sample' : 'batch'
    const replayKeyVersion = 3
    const jobs = this.q.write(() => {
      const created = input.members.map((member, i) => {
        const key = i ? `${input.batchId}/${i}` : input.batchId
        return this.q.admit(key, fieldSelection({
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
          ...(distinctReasoning ? { reasoningTarget: distinctReasoning } : {}),
          model: input.target.model,
          options: input.options,
          strategy: input.strategy,
          catalogConcurrency: input.catalogConcurrency,
          mode,
          requestDigest: input.selectionDigest,
          replayKeyVersion,
          batchId: input.batchId,
          ...(input.startPage !== null ? { startPage: input.startPage } : {}),
        }))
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
    const basePin = this.buildAdmissionPin(
      input.target,
      initialConfig,
      codexAccountFingerprint,
      distinctReasoning,
      reasoningConfig,
      claudeAccountFingerprint,
      epochs,
    )
    for (const job of jobs) this.admissionPins.set(job.id, basePin)
    this.schedule()
    return jobs
  }

  resume(
    id: string,
    confirmedUnknown: boolean,
    change?: Target,
    initialConfig?: ModelConfig,
    reasoningChange?: Target,
    reasoningConfig?: ModelConfig,
    claudeAccountFingerprint?: string,
    opts?: {
      expectedSelectionId?: string
      expectedControlVersion?: number
      sharedClaudeAccountPin?: ClaudeAccountPin
      sharedCodexAccountPin?: CodexAccountPin
      claudeAuthEpoch?: number
      codexAuthEpoch?: number
      cleanRestart?: boolean
    },
  ) {
    if (this.closing) throw Error('draining')
    if (confirmedUnknown !== true && this.q.unknown(id).length) throw Error('unknown_call')
    const replacement = target.optional().safeParse(change)
    const reasoningReplacement = target.optional().safeParse(reasoningChange)
    if (!replacement.success || !reasoningReplacement.success) throw Error('invalid_connection')
    const existing = this.q.get(id)
    if (opts?.expectedControlVersion !== undefined && existing.controlVersion !== opts.expectedControlVersion) {
      throw Error('control_conflict')
    }
    if (opts?.expectedSelectionId !== undefined && existing.inputs.selectionId !== opts.expectedSelectionId) {
      throw Error('control_conflict')
    }
    if (hasIncompletePages(existing.inputs.incompletePages))
      throw Error('source_incomplete')
    const nextFields = replacement.data ?? normalizeLegacyTarget(existing.inputs.target)
    const nextReasoningRaw =
      reasoningReplacement.data ??
      (replacement.data ? undefined : normalizeLegacyTarget(existing.inputs.reasoningTarget))
    const distinctReasoning =
      nextReasoningRaw && nextFields && !isDeepStrictEqual(nextReasoningRaw, nextFields)
        ? nextReasoningRaw
        : undefined
    if (nextFields) assertReasoningTarget(distinctReasoning ?? nextFields)
    const hasReplacement = Boolean(replacement.data || reasoningReplacement.data)
    const cleanRestart = opts?.cleanRestart === true
    const resumeOpts =
      opts?.expectedSelectionId !== undefined || opts?.expectedControlVersion !== undefined || cleanRestart
        ? {
            ...(opts?.expectedSelectionId !== undefined ? { expectedSelectionId: opts.expectedSelectionId } : {}),
            ...(opts?.expectedControlVersion !== undefined ? { expectedControlVersion: opts.expectedControlVersion } : {}),
            ...(cleanRestart ? { cleanRestart: true } : {}),
          }
        : undefined
    let resumeRollback: ResumeRollback
    if (hasReplacement && nextFields) {
      // Validate existing options against replacement target bounds BEFORE committing resume or clearing unknown calls (P4-17).
      const strategy = existing.inputs.strategy === 'CATALOG' ? 'CATALOG' : 'ARTICLE'
      const bounds = effectiveTargetBounds(nextFields, distinctReasoning)
      if (
        existing.inputs.options !== undefined
          ? !supportedOptions(strategy, existing.inputs.options, bounds)
          : strategy === 'CATALOG' && bounds.contextTokens <= MAX_CATALOG_STAGE_RESERVE
      ) {
        throw Error('selection_invalid')
      }
      const nextInputs = fieldSelection({
        ...existing.inputs,
        target: nextFields,
        model: nextFields.model,
        selectionId: randomUUID(),
        replayKeyVersion: 3,
      }, cleanRestart ? undefined : existing.inputs) as typeof existing.inputs
      if (distinctReasoning) nextInputs.reasoningTarget = distinctReasoning
      else delete nextInputs.reasoningTarget
      if (cleanRestart) {
        nextInputs.cleanRestart = true
        nextInputs.cleanRestartAfterVersion = existing.version
      } else {
        delete nextInputs.cleanRestart
      }
      resumeRollback = this.q.resume(id, nextInputs, confirmedUnknown === true, resumeOpts)
    } else {
      resumeRollback = this.q.resume(id, undefined, confirmedUnknown === true, resumeOpts)
    }
    this.pruneAdmissionPins()
    const pin = this.buildAdmissionPin(
      nextFields,
      initialConfig,
      undefined,
      distinctReasoning,
      reasoningConfig,
      claudeAccountFingerprint,
      opts
        ? {
            ...(opts.claudeAuthEpoch !== undefined ? { claudeAuthEpoch: opts.claudeAuthEpoch } : {}),
            ...(opts.codexAuthEpoch !== undefined ? { codexAuthEpoch: opts.codexAuthEpoch } : {}),
            ...(opts.sharedClaudeAccountPin ? { claudeAccountPin: opts.sharedClaudeAccountPin } : {}),
            ...(opts.sharedCodexAccountPin ? { codexAccountPin: opts.sharedCodexAccountPin } : {}),
          }
        : undefined,
    )
    pin.resumeRollback = resumeRollback
    this.admissionPins.set(id, pin)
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
      reasoningTarget?: Target
      reasoningConfig?: ModelConfig
      claudeAccountFingerprint?: string
      codexAuthEpoch?: number
      claudeAuthEpoch?: number
    },
  ): DurableCommandResult {
    if (this.closing && (cmd.action === 'resume' || cmd.action === 'retry')) throw Error('draining')
    const outcome = this.q.durableCommand(id, cmd, {
      clearUnknown: opts?.confirmedUnknown === true,
      hasUnknown: () => this.q.unknown(id).length > 0,
      beforeResume: inputs => {
        const reasoning = normalizeLegacyTarget(inputs.reasoningTarget ?? inputs.target)
        if (reasoning) assertReasoningTarget(reasoning)
      },
    })
    if (!outcome.replayed) {
      if (outcome.signalWorker && this.active?.id === id) {
        this.active.control(outcome.signalWorker)
      }
      if (outcome.schedule) {
        this.pruneAdmissionPins()
        const head = this.q.get(id)
        const effectiveTarget = opts?.effectiveTarget ?? normalizeLegacyTarget(head.inputs.target)
        const effectiveReasoning = opts?.reasoningTarget ?? normalizeLegacyTarget(head.inputs.reasoningTarget)
        const distinctReasoning =
          effectiveReasoning && effectiveTarget && !isDeepStrictEqual(effectiveReasoning, effectiveTarget)
            ? effectiveReasoning
            : undefined
        const pin = this.buildAdmissionPin(
          effectiveTarget,
          opts?.initialConfig,
          undefined,
          distinctReasoning,
          opts?.reasoningConfig,
          opts?.claudeAccountFingerprint,
          opts && (opts.codexAuthEpoch !== undefined || opts.claudeAuthEpoch !== undefined)
            ? {
                ...(opts.codexAuthEpoch !== undefined ? { codexAuthEpoch: opts.codexAuthEpoch } : {}),
                ...(opts.claudeAuthEpoch !== undefined ? { claudeAuthEpoch: opts.claudeAuthEpoch } : {}),
              }
            : undefined,
        )
        if (outcome.resumeRollback) pin.resumeRollback = outcome.resumeRollback
        this.admissionPins.set(id, pin)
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
      reasoningTarget?: Target | null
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
    // P4R2-12: Resolve omitted target/reasoning/settings against the current pending selection (if present)
    // BEFORE falling back to the active selection, matching DurableInputs's baseline editor view.
    const pendingRow = existing.pendingSelection ? this.q.selection(id, existing.pendingSelection) : null
    const baseInputs = pendingRow ? pendingRow.inputs : existing.inputs
    const existingTarget = normalizeLegacyTarget(baseInputs.target)
    if (!input.target && !existingTarget) throw Error('selection_invalid')
    const effectiveTarget = input.target ?? existingTarget!
    // Preserve baseline reasoningTarget when input.reasoningTarget is omitted (undefined),
    // explicitly follow fields when input.reasoningTarget === null, or adopt explicit target (P4-9, P4R2-12).
    const rawReasoning =
      input.reasoningTarget === null
        ? undefined
        : input.reasoningTarget !== undefined
          ? input.reasoningTarget
          : normalizeLegacyTarget(baseInputs.reasoningTarget)
    const distinctReasoning =
      rawReasoning && !isDeepStrictEqual(rawReasoning, effectiveTarget) ? rawReasoning : undefined
    const nextStartPage =
      input.startPage !== undefined
        ? input.startPage
        : typeof baseInputs.startPage === 'number'
          ? baseInputs.startPage
          : null
    const nextConcurrency =
      strategy === 'CATALOG'
        ? (input.catalogConcurrency ?? (Number(baseInputs.catalogConcurrency) || 1))
        : 1
    const nextOptions = buildValidatedOptions(
      strategy,
      baseInputs.options,
      input.methodSettings,
      nextStartPage,
      effectiveTargetBounds(effectiveTarget, distinctReasoning),
    )
    checkCalculationReader(schema, nextOptions)
    const nextInputs = fieldSelection({
      ...existing.inputs,
      schemaRevisionId: revision.id,
      schema,
      selectionId: randomUUID(),
      target: effectiveTarget,
      model: effectiveTarget.model,
      options: nextOptions,
      catalogConcurrency: nextConcurrency,
      // Always retain replayKeyVersion 3 across all Change inputs edits (P4-9, P4-16).
      replayKeyVersion: 3,
      ...(nextStartPage !== null ? { startPage: nextStartPage } : {}),
    }, baseInputs) as typeof existing.inputs
    if (distinctReasoning) nextInputs.reasoningTarget = distinctReasoning
    else delete nextInputs.reasoningTarget
    if (nextStartPage === null) delete nextInputs.startPage
    delete nextInputs.cleanRestart
    const existingFloor =
      typeof existing.inputs.cleanRestartAfterVersion === 'number' &&
      Number.isSafeInteger(existing.inputs.cleanRestartAfterVersion) &&
      existing.inputs.cleanRestartAfterVersion > 0
        ? existing.inputs.cleanRestartAfterVersion
        : 0
    const baseFloor =
      typeof baseInputs.cleanRestartAfterVersion === 'number' &&
      Number.isSafeInteger(baseInputs.cleanRestartAfterVersion) &&
      baseInputs.cleanRestartAfterVersion > 0
        ? baseInputs.cleanRestartAfterVersion
        : 0
    const restoredFloor = this.q.restoredCleanFloor(id)
    const preservedFloor = Math.max(existingFloor, baseFloor, restoredFloor)
    if (preservedFloor > 0) nextInputs.cleanRestartAfterVersion = preservedFloor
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
    let preflightRejected = false
    const admissionPin = this.admissionPins.get(job.id)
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
      const targetPin = normalizeLegacyTarget(inputs.target)
      const reasoningPin = inputs.reasoningTarget !== undefined ? normalizeLegacyTarget(inputs.reasoningTarget) : undefined
      const pinBounds = targetPin ? effectiveTargetBounds(targetPin, reasoningPin) : undefined
      if (source.generation !== inputs.generation || source.sha256 !== inputs.sourceSha256 ||
          source.digest !== inputs.sourceDigest || source.projectId !== inputs.projectId ||
          schema.projectId !== inputs.projectId || !isDeepStrictEqual(currentSchema, inputs.schema) ||
          !currentSchema.recordScope || !supportedOptions(strategyOf(currentSchema.recordScope), inputs.options, pinBounds)) return
      // Pending work admitted by older builds must fail before probing the provider.
      if (hasIncompletePages(source.info.incompletePages) || hasIncompletePages(inputs.incompletePages))
        throw Error('source_incomplete')
      error = 'provider_unavailable'
      if (admissionPin?.invalidated) {
        throw Error('connection_changed')
      }
      const targetProvider = targetPin?.provider
      const reasoningProvider = reasoningPin?.provider
      if (
        (targetProvider === 'codex-cli' || reasoningProvider === 'codex-cli') &&
        admissionPin &&
        this.getCodexAuthEpoch &&
        this.getCodexAuthEpoch() !== admissionPin.codexAuthEpoch
      ) {
        throw Error('connection_changed')
      }
      if (
        (targetProvider === 'claude-code' || reasoningProvider === 'claude-code') &&
        admissionPin &&
        this.getClaudeAuthEpoch &&
        this.getClaudeAuthEpoch() !== admissionPin.claudeAuthEpoch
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
      } else if (reason instanceof Error && preflightErrors.has(reason.message)) {
        error = reason.message
        preflightRejected = true
      }
    } finally {
      this.active = undefined
      this.liveProgress.delete(job.id)
      try {
        const current = this.q.db.prepare('SELECT state, attempt, epoch, intent FROM job WHERE id=?').get(job.id)
        if (current && current.state === 'running' && current.attempt === job.attempt && Number(current.epoch) === job.epoch) {
          const finishError = current.intent === 'RUN' ? error : undefined
          if (!worker && preflightRejected && admissionPin?.resumeRollback) {
            this.q.finishWithPreflightRollback(job, finishError, admissionPin.resumeRollback)
          } else {
            this.q.finish(job, finishError)
          }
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
            this.currentExecution = this.execute(next)
            await this.currentExecution
          } catch {
            this.unsaved = true
          } finally {
            this.currentExecution = undefined
          }
        }
      } catch {
        this.unsaved = true
      } finally {
        this.pump = undefined
      }
    })
  }

  /** Only a confirmed document deletion can interrupt all its queued and active runs.
   * Wait for the specific worker holding the PDF, never for the rest of the batch. */
  async stopForDocumentDeletion(projectId: string, documentId: string) {
    const ids = this.q.write(() => {
      const rows = this.q.db.prepare(`SELECT j.id, j.intent FROM job j
        JOIN source_revision sr ON sr.id=j.source
        WHERE sr.documentId=? AND j.project=? AND j.state IN ('queued','running')`).all(documentId, projectId)
      for (const row of rows) if (row.intent !== 'STOP') this.q.command(String(row.id), 'STOP')
      return new Set(rows.map(row => String(row.id)))
    })
    this.pruneAdmissionPins()
    if (this.active && ids.has(this.active.id)) this.active.control('STOP')
    if (this.isDocumentActive(documentId)) await this.currentExecution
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
