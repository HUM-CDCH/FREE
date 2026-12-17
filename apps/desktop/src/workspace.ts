import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { isRecord } from 'extraction/schema'
import { approveSample, parseDraft } from './definition.ts'
import { reviewExcerpts } from './evidence.ts'
import { directory } from './directory.ts'
import { Advice } from './advice.ts'
import { preferencesDdl } from './archive.ts'
import type { CodexRuntimeManager } from './codex-runtime.ts'
import { pinnedTarget, type Connections, type ModelConfig, type Spec } from './connections.ts'
import type { Engine, Request } from './engine.ts'
import { displayName, type Library, type Source } from './library.ts'
import { OCR_MODELS, type OcrModel } from './models.ts'
import type { ComponentInventory, Preparation } from './preparation.ts'
import type { Job, Queue } from './queue.ts'
import type { Decision, Page, Reviews } from './reviews.ts'
import type { CodexAuthController, CodexCatalogResult, complete } from './transport.ts'

const uuid = z.uuid(), version = z.int().positive(), revision = z.int().nonnegative()
const empty = z.strictObject({}), byId = z.strictObject({ id: uuid })
const name = z.string().trim().min(1).max(1000)
const pair = byId.extend({ version, revision })
const device = z.object({ model: z.string(), device: z.string(), version: z.string().optional(), fallback: z.string().optional() })
const info = z.object({ layout: device.optional(), ocr: device.nullish(), incompletePages: z.array(version).default([]) })
function visible({ id, documentId, projectId, name, generation, sha256, digest, info: data }: Source) {
  return { id, documentId, projectId, name: displayName(name), generation, sha256, digest, info: info.parse(data) }
}

const summary = z.object({
  id: uuid, documentId: uuid.nullable(), state: z.enum(['queued', 'running', 'interrupted', 'paused', 'stopped', 'complete', 'failed']),
  version: revision, epoch: revision, intent: z.enum(['RUN', 'STOP', 'PAUSE']), unknown: revision,
  error: z.string().regex(/^[a-z_]{1,48}$/).nullable().catch('unexpected_exit'),
  inputs: z.object({
    sourceName: z.string().transform(displayName), sourceRevisionId: uuid, schemaRevisionId: uuid,
    selectionId: uuid, strategy: z.enum(['ARTICLE', 'CATALOG']), mode: z.enum(['single', 'batch', 'sample']),
    target: pinnedTarget.strip(), incompletePages: z.array(version), batchId: uuid.optional(),
    catalogConcurrency: z.int().positive().optional(),
  }),
})
export type JobSummary = z.infer<typeof summary>
export type WorkspaceState = ReturnType<Workspace['state']>
export type WorkspacePreferences = {
  setupWizard: { completed: boolean; skipped: boolean }
  ocrModel: OcrModel
  ocrModelChosen: boolean
  wizardNeeded: boolean
}
export const ocrModelSchema = z.enum(OCR_MODELS)
const componentKindSchema = z.enum(['layout', 'ocr', 'surya', 'cuda'])
const setupWizardPatch = z.strictObject({ completed: z.boolean().optional(), skipped: z.boolean().optional() })
const setPreferencesSchema = z.strictObject({ setupWizard: setupWizardPatch.optional(), ocrModel: ocrModelSchema.nullish() })
type Probe = (config: ModelConfig) => Promise<void>
type Render = (job: Job, page: Page, format: 'csv' | 'xlsx' | 'json') => Promise<Uint8Array>

export class Workspace {
  private readonly advice: Advice
  private readonly pending = new Set<Promise<unknown>>()
  private closing = false
  private drain?: Promise<null>

  constructor(
    private readonly q: Queue,
    private readonly library: Library,
    private readonly connections: Connections,
    private readonly engine: Engine,
    private readonly reviews: Reviews,
    private readonly probe: Probe,
    private readonly render: Render,
    private readonly weights: (ocr: boolean, ocrModel?: OcrModel) => Promise<{ ready: true }>,
    private readonly shutdown?: AbortSignal,
    private readonly preparation?: Preparation,
    private readonly codexModels?: (signal: AbortSignal) => Promise<CodexCatalogResult>,
    private readonly codexAuth?: CodexAuthController,
    private readonly codexRuntime?: CodexRuntimeManager,
    send?: typeof complete,
  ) {
    this.advice = new Advice(q, connections, send)
    q.write(() => q.db.exec(preferencesDdl))
  }

  private readPreferences(inventory: ComponentInventory[]): WorkspacePreferences {
    const rows = this.q.db.prepare("SELECT key, value FROM preference WHERE key IN ('setupWizard', 'ocrModel')").all()
    let setupWizard = { completed: false, skipped: false }
    let ocrModel: OcrModel | undefined
    let ocrModelChosen = false
    for (const row of rows) {
      if (row.key === 'setupWizard') {
        try {
          const parsed = z.strictObject({ completed: z.boolean(), skipped: z.boolean() }).safeParse(JSON.parse(String(row.value)))
          if (parsed.success) setupWizard = parsed.data
        } catch { /* ignore malformed */ }
      } else if (row.key === 'ocrModel') {
        try {
          const parsed = ocrModelSchema.safeParse(JSON.parse(String(row.value)))
          if (parsed.success) {
            ocrModel = parsed.data
            ocrModelChosen = true
          }
        } catch { /* ignore malformed */ }
      }
    }
    if (!ocrModel) {
      const graniteInstalled = inventory.some(item => item.kind === 'ocr' && item.installed)
      const suryaInstalled = inventory.some(item => item.kind === 'surya' && item.installed)
      ocrModel = graniteInstalled && !suryaInstalled ? 'granite_docling_v2_2b' : 'surya'
    }
    const hasAnyDocument = !!this.q.db.prepare('SELECT 1 FROM document LIMIT 1').get()
    const wizardNeeded = !setupWizard.completed && !setupWizard.skipped && !hasAnyDocument
    return { setupWizard, ocrModel, ocrModelChosen, wizardNeeded }
  }

  private savePreferences(patch: z.infer<typeof setPreferencesSchema>): WorkspacePreferences {
    const inventory = this.preparation?.inventory() ?? []
    const current = this.readPreferences(inventory)
    const nextWizard = patch.setupWizard ? { ...current.setupWizard, ...patch.setupWizard } : undefined
    const nextOcr = patch.ocrModel ?? undefined
    this.q.write(() => {
      const upsert = this.q.db.prepare(
        'INSERT INTO preference(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
      )
      if (nextWizard) upsert.run('setupWizard', JSON.stringify(nextWizard))
      if (nextOcr) upsert.run('ocrModel', JSON.stringify(nextOcr))
    })
    return this.readPreferences(inventory)
  }

  private active() {
    return this.pending.size > 0 ||
      this.preparation?.read()?.state === 'downloading' ||
      this.codexRuntime?.isBusy() === true ||
      !!this.q.db.prepare("SELECT 1 FROM job WHERE state IN ('running','queued') LIMIT 1").get()
  }

  private hasActiveCodexJob(): boolean {
    const rows = this.q.db.prepare(`
      SELECT json_extract(s.inputs, '$.target.provider') AS provider
      FROM job j JOIN selection s ON s.job=j.id AND s.id=j.selection
      WHERE j.state IN ('running', 'queued')
    `).all()
    return rows.some(row => row.provider === 'codex-cli')
  }

  private state(projectId?: string) {
    const { library, connections, q } = this
    const jobs = projectId ? q.db.prepare(`
      SELECT j.id,r.documentId,j.state,j.version,j.epoch,j.intent,j.error,
        (SELECT count(*) FROM call c WHERE c.job=j.id AND c.answered=0) AS unknown,
        json_remove(s.inputs,'$.schema','$.options') AS inputs
      FROM job j JOIN selection s ON s.job=j.id AND s.id=j.selection
      LEFT JOIN source_revision r ON r.id=j.source
      WHERE j.project=? ORDER BY j.rowid DESC`).all(projectId)
      .map(row => summary.parse({ ...row, inputs: JSON.parse(String(row.inputs)) })) : []
    const targets = connections.list()
    const modelInventory = this.preparation?.inventory() ?? []
    const preferences = this.readPreferences(modelInventory)
    return {
      ...directory(q.db), projectId, jobs, active: this.active(), connections: targets,
      sessionMissing: connections.missingSessions(targets), preparation: this.preparation?.read() ?? null,
      cuda: this.preparation?.cuda ?? null,
      codexRuntime: this.codexRuntime?.snapshot() ?? null,
      modelInventory,
      preferences,
      roles: { chat: connections.current('chat'), schema: connections.current('schema'), extract: connections.current('extract') },
      sources: projectId ? library.sources(projectId).map(visible) : [],
      schemas: projectId ? library.schemas(projectId) : [],
    }
  }

  private display(id: string, page: Page) {
    reviewExcerpts(page.values, () => this.library.reviewSource(this.q.get(id).inputs))
    return page
  }

  private consent(candidate: unknown) {
    const current = this.connections.current('extract')
    if (!current || !isDeepStrictEqual(current, candidate)) throw Error('connection_changed')
  }

  async call(method: string, params: unknown): Promise<unknown> {
    if (!isRecord(params) || Object.getPrototypeOf(params) !== Object.prototype) throw Error('invalid_request')
    switch (method) {
      case 'state': return this.state(z.strictObject({ projectId: uuid.optional() }).parse(params).projectId)
      case 'prepareExit':
        empty.parse(params)
        this.closing = true
        return this.active()
      case 'drain':
        empty.parse(params)
        this.closing = true
        this.preparation?.cancel()
        this.codexRuntime?.cancel()
        return this.drain ??= Promise.allSettled([
          this.engine.drain(),
          this.preparation?.finish(),
          this.codexAuth?.dispose(),
          this.codexRuntime?.drain(),
          ...this.pending,
        ]).then(results => {
          if (results.some(r => r.status === 'rejected')) throw Error('save_failed')
          return null
        })
      case 'cancelExit':
        empty.parse(params)
        if (this.drain) {
          await this.drain.catch(() => {})
          this.engine.reopen()
        }
        this.drain = undefined
        this.closing = false
        return null
      case 'pdf': return this.library.source(byId.parse(params).id).pdf
      case 'markdown': {
        const { id, page } = byId.extend({ page: version.max(2000) }).parse(params)
        try { return this.library.markdown(id, page) }
        catch { throw Error('invalid_source') }
      }
      case 'review': {
        const p = pair.partial({ version: true, revision: true }).parse(params)
        return this.display(p.id, this.reviews.read(p.id, p.version, p.revision))
      }
    }
    if (this.closing) throw Error('draining')
    const result = this.execute(method, params)
    if (!(result instanceof Promise)) return result ?? null
    this.pending.add(result)
    try { return (await result) ?? null }
    finally { this.pending.delete(result) }
  }

  private execute(method: string, params: Record<string, unknown>) {
    const { library, connections, engine, reviews } = this
    switch (method) {
      case 'conversation': return this.advice.list(z.strictObject({ projectId: uuid }).parse(params).projectId)
      case 'ask': {
        const timeout = AbortSignal.timeout(180_000)
        return this.advice.ask(params, this.shutdown ? AbortSignal.any([timeout, this.shutdown]) : timeout)
      }
      case 'codexModels': {
        empty.parse(params)
        const timeout = AbortSignal.timeout(20_000)
        const signal = this.shutdown ? AbortSignal.any([timeout, this.shutdown]) : timeout
        return this.codexModels ? this.codexModels(signal) : { status: 'not_installed', models: [] }
      }
      case 'codexAuthStatus':
        empty.parse(params)
        return this.codexAuth ? this.codexAuth.status() : { state: 'not_installed' }
      case 'codexLoginStart':
        empty.parse(params)
        if (!this.codexAuth) throw Error('provider_unavailable')
        return this.codexAuth.startLogin()
      case 'codexLoginCancel':
        empty.parse(params)
        return this.codexAuth ? this.codexAuth.cancelLogin() : { cancelled: true }
      case 'codexLogout':
        empty.parse(params)
        return this.codexAuth ? this.codexAuth.logout() : { state: 'unauthenticated' }
      case 'codexRuntimeInstall': {
        if (!this.codexRuntime) throw Error('codex_unsupported_target')
        const p = z.strictObject({ offerId: z.string().min(1).max(200), confirmed: z.literal(true) }).parse(params)
        return this.codexRuntime.install(p)
      }
      case 'codexRuntimeCancel':
        empty.parse(params)
        return this.codexRuntime ? this.codexRuntime.cancel() : { cancelled: false }
      case 'codexRuntimeVerify':
        empty.parse(params)
        if (!this.codexRuntime) throw Error('codex_unsupported_target')
        return this.codexRuntime.verify(this.shutdown)
      case 'codexRuntimeRemove': {
        if (!this.codexRuntime) throw Error('codex_unsupported_target')
        const p = z.strictObject({ confirmed: z.literal(true) }).parse(params)
        if (this.hasActiveCodexJob() || this.codexAuth?.hasActiveLogin?.()) {
          throw Error('codex_runtime_busy')
        }
        return this.codexRuntime.remove(p)
      }
      case 'downloadWeights':
        if (!this.preparation) throw Error('invalid_request')
        if (Object.hasOwn(params, 'items')) return this.preparation.startBatch(params)
        return this.preparation.start(params)
      case 'cancelDownload':
        empty.parse(params)
        return this.preparation?.cancel()
      case 'verifyWeights': {
        if (!this.preparation) throw Error('invalid_request')
        if (this.active()) throw Error('download_busy')
        const { kind } = z.strictObject({ kind: componentKindSchema }).parse(params)
        return this.preparation.verify(kind, this.shutdown).catch(err => {
          if (this.closing && err instanceof Error && err.message === 'cancelled') return { kind, valid: false }
          throw err
        })
      }
      case 'deleteWeights': {
        if (!this.preparation) throw Error('invalid_request')
        if (this.active()) throw Error('download_busy')
        const { kind } = z.strictObject({ kind: componentKindSchema }).parse(params)
        return this.preparation.remove(kind)
      }
      case 'setPreferences':
        return this.savePreferences(setPreferencesSchema.parse(params))
      case 'weights': {
        const p = z.strictObject({ ocr: z.boolean(), ocrModel: ocrModelSchema.nullish() }).parse(params)
        const ocrModel = p.ocrModel ?? this.readPreferences(this.preparation?.inventory() ?? []).ocrModel
        return this.weights(p.ocr, ocrModel)
      }
      case 'keyring':
        empty.parse(params)
        return connections.availability()
      case 'addConnection': return connections.add(params as Spec)
      case 'reauthorize': {
        const p = z.strictObject({ target: pinnedTarget, apiKey: z.string() }).parse(params)
        return connections.reauthorize(p.target, p.apiKey)
      }
      case 'assign': return connections.assign(params)
      case 'forget': return connections.forget(byId.parse(params).id)
      case 'probe': {
        const { id } = byId.parse(params)
        const target = connections.list().find(t => t.id === id)
        if (!target) throw Error('connection_missing')
        return connections.load(target).then(this.probe).then(() => null)
      }
      case 'createProject': return library.create(z.strictObject({ name }).parse(params).name)
      case 'renameProject': {
        const p = byId.extend({ name }).parse(params)
        return library.rename(p.id, p.name)
      }
      case 'deleteProject': return library.delete(byId.parse(params).id)
      case 'importPDF': {
        const p = z.strictObject({ projectId: uuid, path: z.string().min(1), ocr: z.boolean(), ocrModel: ocrModelSchema.nullish() }).parse(params)
        const ocrModel = p.ocrModel ?? this.readPreferences(this.preparation?.inventory() ?? []).ocrModel
        return library.importPDF(p.projectId, p.path, p.ocr, ocrModel).then(visible)
      }
      case 'reprocess': {
        const p = byId.extend({ ocr: z.boolean(), ocrModel: ocrModelSchema.nullish() }).parse(params)
        const ocrModel = p.ocrModel ?? this.readPreferences(this.preparation?.inventory() ?? []).ocrModel
        return library.reprocess(p.id, p.ocr, ocrModel).then(visible)
      }
      case 'saveSchema': {
        const p = z.strictObject({ projectId: uuid, definition: z.unknown() }).parse(params)
        return library.saveSchema(p.projectId, parseDraft(p.definition))
      }
      case 'approveSchema': return approveSample(this.q, library, byId.parse(params).id)
      case 'admit':
        this.consent(params.target)
        return engine.admit(params as Request).map(job => job.id)
      case 'control': {
        const p = byId.extend({ intent: z.enum(['PAUSE', 'STOP']) }).parse(params)
        return engine.control(p.id, p.intent)
      }
      case 'resume': {
        const p = byId.extend({ confirmedUnknown: z.boolean(), target: pinnedTarget.optional() }).parse(params)
        if (p.target) this.consent(p.target)
        return engine.resume(p.id, p.confirmedUnknown, p.target)
      }
      case 'decide': {
        const p = pair.extend({ valueId: z.string().min(1), decision: z.unknown() }).parse(params)
        return this.display(p.id, reviews.decide(p.id, p.version, p.revision, p.valueId, p.decision as Decision))
      }
      case 'finalize': {
        const p = pair.parse(params)
        return this.display(p.id, reviews.finalize(p.id, p.version, p.revision))
      }
      case 'export': {
        const { id, version, revision, format } = pair.extend({ format: z.enum(['csv', 'json', 'xlsx']) }).parse(params)
        const page = reviews.read(id, version, revision)
        const selected = this.q.db.prepare('SELECT inputs FROM selection WHERE job=? AND id=?').get(id, this.q.selectionAt(id, version))
        const job = { ...this.q.get(id), version, inputs: JSON.parse(String(selected!.inputs)) }
        return this.render(job, page, format).then(bytes => Buffer.from(bytes).toString('base64'))
      }
      default: throw Error('invalid_request')
    }
  }
}
