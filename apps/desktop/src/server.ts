import { execFile, spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { AcceleratorSlot } from './accelerator-slot.ts'
import { CodexRuntimeManager } from './codex-runtime.ts'
import {
  Connections,
  containsAuthUrl,
  credentialFingerprint,
  nativeFieldProtocol,
  normalizeLegacyTarget,
  sameCompatBaseUrl,
  sameModelConfig,
  type ModelConfig,
  type Target,
} from './connections.ts'
import { DurableStore } from './durable.ts'
import { Engine } from './engine.ts'
import { validator } from './evidence.ts'
import { render } from './export.ts'
import { serveRpc } from './rpc-frame.ts'
import { Library, type SourceLayout } from './library.ts'
import type { OcrModel } from './models.ts'
import { Preparation } from './preparation.ts'
import { createPageCounter } from './pdf-page-count.ts'
import { verifiedReviewModels } from './review-signals.ts'
import { Queue } from './queue.ts'
import { Reviews } from './reviews.ts'
import { complete, tokenize, createCodexAuthController, listCodexModels, resolveCodexExecutable, type BeforeRetry } from './transport.ts'
import { probe } from './probe.ts'
import { screenGuidance, start } from './worker.ts'
import { access } from './vault.ts'
import { Workspace } from './workspace.ts'

const [profile, python, scripts, source] = process.argv.slice(2)
const shutdown = new AbortController()
const inherited = ['PATH', 'SystemRoot', 'WINDIR', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA',
  'TMP', 'TEMP', 'TMPDIR', 'XDG_CACHE_HOME', 'LANG', 'LC_ALL', 'DOCLING_ARTIFACTS_PATH',
  'DOCLING_CACHE_DIR', 'HF_HOME', 'HF_HUB_CACHE', 'HUGGINGFACE_HUB_CACHE', 'TORCH_HOME']
const isolated = {
  windowsHide: true, shell: false, cwd: scripts,
  env: {
    ...Object.fromEntries(inherited.map(k => [k, process.env[k]])),
    PYTHONPATH: source, PYTHONNOUSERSITE: '1', PYTHONSAFEPATH: '1', PYTHONDONTWRITEBYTECODE: '1',
    PYTHONUTF8: '1', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', FREE_DESKTOP: '1',
  },
}

const phaseInfo = z.object({
  model: z.string(),
  version: z.string().optional(),
  device: z.string(),
  fallback: z.string().optional(),
})
const manifest = z.object({
  generation: z.string().min(1),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  layout: phaseInfo.optional(),
  ocr: phaseInfo.nullish(),
  incompletePages: z.array(z.int().positive()).optional(),
})
const ready = z.strictObject({ ready: z.literal(true) })
const cudaScript = ['-B', '-u', '-S', resolve(scripts, 'free_cuda.py')]
const acceleratorSlot = new AcceleratorSlot()

function verifyCudaRuntime(folder: string, spec: string, signal: AbortSignal): Promise<boolean> {
  return new Promise<boolean>((accept, reject) => {
    const stop = AbortSignal.any([signal, shutdown.signal, AbortSignal.timeout(600_000)])
    if (stop.aborted) {
      if (signal.aborted || shutdown.signal.aborted) return reject(Error('cancelled'))
      return accept(false)
    }
    const child = execFile(python, [...cudaScript, 'verify', folder], {
      ...isolated, env: { ...isolated.env, FREE_CUDA: spec, FREE_CUDA_WATCH: '1' },
    }, error => {
      stop.removeEventListener('abort', cancel)
      if (signal.aborted || shutdown.signal.aborted) return reject(Error('cancelled'))
      if (stop.aborted || error) return accept(false)
      accept(true)
    })
    const cancel = () => {
      child.stdin?.destroy()
      const timer = setTimeout(() => child.kill('SIGKILL'), 2000)
      timer.unref()
      child.once('exit', () => clearTimeout(timer))
    }
    stop.addEventListener('abort', cancel, { once: true })
    child.stdin?.on('error', () => child.stdin?.destroy())
  })
}

const preparation = new Preparation(profile + '-models', undefined, process.env.FREE_CUDA, (folder, spec, signal) =>
  new Promise<void>((accept, reject) => {
    const stop = AbortSignal.any([signal, shutdown.signal, AbortSignal.timeout(1_800_000)])
    stop.throwIfAborted()
    const child = execFile(python, [...cudaScript, 'install', folder], {
      ...isolated, env: { ...isolated.env, FREE_CUDA: spec, FREE_CUDA_WATCH: '1' },
    }, error => {
      stop.removeEventListener('abort', cancel)
      if (error || stop.aborted) reject(Error('installation_failed'))
      else accept()
    })
    // Close this private, empty pipe to let the installer unwind and stop its probe.
    const cancel = () => child.stdin!.destroy()
    stop.addEventListener('abort', cancel, { once: true })
    child.stdin!.on('error', cancel)
  }), verifyCudaRuntime, acceleratorSlot)

function runPdf<T>(
  request: { ocr: boolean; ocrModel?: OcrModel; layout?: SourceLayout; pdf?: string; run?: string },
  shape: z.ZodType<T>,
  retry = false,
): Promise<T> {
  const gpu = request.pdf && !retry ? preparation.runtime : null
  const args = gpu ? [...cudaScript, 'run', gpu.folder] : ['-u', resolve(scripts, 'pdf.py')]
  const env = gpu ? { ...isolated.env, FREE_CUDA: gpu.spec }
    : retry ? { ...isolated.env, FREE_CUDA_FAILED: '1' } : isolated.env
  return new Promise((accept, reject) => {
    const limit = 1024 * 1024
    let marker = '', sent = false
    const child = execFile(python, args, {
      ...isolated, env, encoding: 'buffer', signal: shutdown.signal, killSignal: 'SIGKILL',
      maxBuffer: limit + (gpu ? 7 : 0), timeout: request.pdf ? 3_600_000 : 120_000,
    }, async (error, bytes) => {
      // execFile can report an error before all of the child's pipes have closed.
      await closed
      if (shutdown.signal.aborted) return reject(Error('conversion_failed'))
      if (gpu && !sent && !marker && !bytes.length && !error?.killed) return accept(runPdf(request, shape, true))
      try {
        if (!sent || bytes.length - marker.length > limit) throw Error()
        const output = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(marker.length))
        if (!/^[^\n\r]+\r?\n$/.test(output)) throw Error()
        const data = JSON.parse(output)
        if (!error) return accept(shape.parse(data))
        if (error.code === 1 && (data.error === 'layout_missing' || data.error === 'ocr_missing'))
          return reject(Error(data.error))
      } catch { /* Python diagnostics are private. */ }
      reject(Error('conversion_failed'))
    })
    const closed = new Promise<void>(done => child.once('close', () => done()))
    child.stdin!.on('error', () => child.kill('SIGKILL'))
    const send = () => {
      sent = true
      child.stdin!.end(JSON.stringify({ ...request, local: preparation.local }) + '\n')
    }
    if (!gpu) send()
    else child.stdout!.on('data', (chunk: Buffer) => {
      if (sent || shutdown.signal.aborted) return
      marker += chunk.toString('latin1')
      if (marker === 'READY\n' || marker === 'READY\r\n') send()
      else if (!'READY\n'.startsWith(marker) && !'READY\r\n'.startsWith(marker)) child.kill('SIGKILL')
    })
  })
}

function pdf<T>(
  request: { ocr: boolean; ocrModel?: OcrModel; layout?: SourceLayout; pdf?: string; run?: string },
  shape: z.ZodType<T>,
): Promise<T> {
  const accelerated = !!request.pdf && (!!preparation.runtime || (process.platform === 'darwin' && process.arch === 'arm64'))
  if (!accelerated) return runPdf(request, shape)
  return acceleratorSlot.run(() => runPdf(request, shape), shutdown.signal).catch(error => {
    if (error instanceof Error && error.message === 'cancelled') throw Error('conversion_failed')
    throw error
  })
}

function open(db: DatabaseSync, profile: string) {
  const q = new Queue(db)
  q.recover()
  const library = new Library(q, profile, (pdfPath, run, ocr, ocrModel, layout) =>
    pdf({ pdf: pdfPath, run, ocr, ocrModel, ...(layout ? { layout } : {}) }, manifest),
    createPageCounter(python, isolated, shutdown.signal),
  )
  library.reconcile()
  const connections = new Connections(q, profile)
  void connections.recoverPendingKeychainCleanup().catch(() => {})

  const hasActiveCodexJob = () => {
    const rows = q.db.prepare(`
      SELECT json_extract(s.inputs, '$.target.provider') AS provider,
             json_extract(s.inputs, '$.reasoningTarget.provider') AS reasoningProvider
      FROM job j JOIN selection s ON s.job=j.id AND s.id=j.selection
      WHERE j.state IN ('running', 'queued')
    `).all()
    return rows.some(row => row.provider === 'codex-cli' || row.reasoningProvider === 'codex-cli')
  }
  let codexAuthRef: ReturnType<typeof createCodexAuthController> | undefined
  const runtimeRoot = process.env.FREE_CODEX_RUNTIME_ROOT?.trim() || undefined
  const codexRuntime = new CodexRuntimeManager({
    runtimeRoot,
    shutdown: shutdown.signal,
    hasActiveCodexJob,
    hasActiveLogin: () => codexAuthRef?.hasActiveLogin() ?? false,
  })
  void codexRuntime.startupInspect()

  const resolveCodexLease = async (signal?: AbortSignal) => {
    if (runtimeRoot) return codexRuntime.acquireExecutable(signal)
    if (process.env.FREE_CODEX_REQUIRED === '1') {
      return { ok: false as const, code: 'codex_unsafe_path' as const }
    }
    // Debug-only fallback when FREE_CODEX_RUNTIME_ROOT is not provided.
    const legacy = resolveCodexExecutable()
    if (!legacy) return { ok: false as const, code: 'codex_not_installed' as const }
    return { ok: true as const, lease: { executable: legacy, release: () => {} } }
  }

  const boundComplete: typeof complete = (config, request, signal, _executable, beforeRetry) =>
    complete(config, request, signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal, resolveCodexLease, beforeRetry)

  const check = (config: ModelConfig, signal = shutdown.signal, beforeRetry?: BeforeRetry) =>
    probe(config, AbortSignal.any([signal, shutdown.signal, AbortSignal.timeout(120_000)]), boundComplete, beforeRetry)

  const durableStore = new DurableStore(q)
  const containsSensitiveGuidanceIn = async (texts: readonly string[]) => {
    const nonEmpty = texts.filter(Boolean)
    if (!nonEmpty.length) return false
    if (
      nonEmpty.some(
        text =>
          containsAuthUrl(text) ||
          Boolean(codexAuthRef?.containsAuthUrl?.(text)) ||
          connections.containsActiveSecret(text),
      )
    ) {
      return true
    }
    return connections.containsAnySecretIn(nonEmpty)
  }

  const engine = new Engine(q, library, async (job, document, signal, admissionPin) => {
    if (admissionPin?.invalidated) throw Error('connection_changed')
    const fieldsTarget = normalizeLegacyTarget(job.inputs.target)
    if (!fieldsTarget) throw Error('connection_changed')
    if (fieldsTarget.model !== job.inputs.model) throw Error('connection_changed')
    const rawReasoningTarget =
      job.inputs.reasoningTarget !== undefined ? normalizeLegacyTarget(job.inputs.reasoningTarget) : undefined
    if (job.inputs.reasoningTarget !== undefined && !rawReasoningTarget) throw Error('connection_changed')
    const reasoningTarget =
      rawReasoningTarget &&
      (rawReasoningTarget.id !== fieldsTarget.id ||
        rawReasoningTarget.model !== fieldsTarget.model ||
        rawReasoningTarget.provider !== fieldsTarget.provider ||
        !sameCompatBaseUrl(fieldsTarget.provider, rawReasoningTarget.baseUrl, fieldsTarget.baseUrl) ||
        rawReasoningTarget.contextTokens !== fieldsTarget.contextTokens ||
        rawReasoningTarget.maxTokens !== fieldsTarget.maxTokens)
        ? rawReasoningTarget
        : undefined

    const loadAndPinConfig = async (
      target: Target,
      pinKey: 'initialConfig' | 'reasoningConfig',
      fpKey: 'initialFingerprint' | 'reasoningFingerprint',
    ): Promise<{ config: ModelConfig; credGen: number }> => {
      const preCredGen = connections.credentialGeneration(target.id)
      const baseConfig = await connections.load(target, { allowHistoricalTarget: true })
      if (connections.credentialGeneration(target.id) !== preCredGen) {
        throw Error('connection_changed')
      }
      const baseFp = credentialFingerprint(baseConfig)
      if (admissionPin) {
        if (admissionPin.invalidated) throw Error('connection_changed')
        if (baseConfig.providerId === 'codex-cli' && baseConfig.codexAuthEpoch !== admissionPin.codexAuthEpoch) {
          throw Error('connection_changed')
        }
        if (baseConfig.providerId === 'claude-code' && baseConfig.claudeAuthEpoch !== admissionPin.claudeAuthEpoch) {
          throw Error('connection_changed')
        }
        const pinnedFp = admissionPin[fpKey]
        if (pinnedFp) {
          if (baseFp !== pinnedFp) {
            throw Error('connection_changed')
          }
        } else {
          admissionPin[fpKey] = baseFp
        }
        const pinnedCfg = admissionPin[pinKey]
        if (pinnedCfg) {
          if (!sameModelConfig(baseConfig, pinnedCfg)) {
            throw Error('connection_changed')
          }
        } else {
          admissionPin[pinKey] = baseConfig
        }
      }
      const codexAccountPin =
        baseConfig.providerId === 'codex-cli' ? (admissionPin?.codexAccountPin ?? {}) : undefined
      const claudeAccountPin =
        baseConfig.providerId === 'claude-code' ? (admissionPin?.claudeAccountPin ?? {}) : undefined
      return {
        credGen: preCredGen,
        config: {
          ...baseConfig,
          ...(codexAccountPin ? { codexAccountPin } : {}),
          ...(claudeAccountPin ? { claudeAccountPin } : {}),
        },
      }
    }

    // P4R5-1 + P4R7-2: Shared synchronous verification callback attached to BOTH HTTP transports
    // (`verifyBeforeDispatchSync`, invoked with ZERO awaits right before every `fetch`) AND Claude
    // CLI spawns (`claudeAccountPin.verifySync`) so revoking/rotating the connection during an async
    // keychain read or `claude auth status` aborts immediately before outbound dispatch.
    const withDispatchGuards = (activeTarget: Target, loaded: ModelConfig, pinnedCredGen: number): ModelConfig => {
      const verifyDispatchSync = () => {
        if (admissionPin?.invalidated) throw Error('connection_changed')
        if (connections.credentialGeneration(activeTarget.id) !== pinnedCredGen) {
          throw Error('connection_changed')
        }
        const snap = connections.snapshotConfig(activeTarget, { allowHistoricalTarget: true })
        if (!snap || !sameModelConfig(snap, loaded)) throw Error('connection_changed')
        if (
          loaded.codexAuthEpoch !== undefined &&
          connections.getCodexAuthEpoch() !== loaded.codexAuthEpoch
        ) {
          throw Error('connection_changed')
        }
        if (
          loaded.claudeAuthEpoch !== undefined &&
          connections.getClaudeAuthEpoch() !== loaded.claudeAuthEpoch
        ) {
          throw Error('connection_changed')
        }
      }
      const basePin = loaded.claudeAccountPin
      return {
        ...loaded,
        ...(!job.inputs.nuExtractVersion && nativeFieldProtocol(loaded) ? { legacyNuExtract: true } : {}),
        verifyBeforeDispatchSync: verifyDispatchSync,
        ...(basePin
          ? {
              claudeAccountPin: {
                get fingerprint() {
                  return basePin.fingerprint
                },
                set fingerprint(v: string | undefined) {
                  basePin.fingerprint = v
                },
                verifySync: verifyDispatchSync,
              },
            }
          : {}),
      }
    }

    // P4R5-1: Load, validate admissionPin, and probe each role strictly JUST BEFORE its own probe
    // (never capturing Reasoning's config before Fields's probe completes!) so forgetting/replacing
    // Reasoning while Fields's probe is pending aborts before dispatching Reasoning's probe.
    signal.throwIfAborted()
    const { config: fieldsConfig, credGen: fieldsCredGen } = await loadAndPinConfig(
      fieldsTarget,
      'initialConfig',
      'initialFingerprint',
    )
    const guardedFieldsConfig = withDispatchGuards(fieldsTarget, fieldsConfig, fieldsCredGen)
    await check(guardedFieldsConfig, signal, async () => {
      if (admissionPin?.invalidated) throw Error('connection_changed')
      if (connections.credentialGeneration(fieldsTarget.id) !== fieldsCredGen) throw Error('connection_changed')
      const fresh = await connections.load(fieldsTarget, { allowHistoricalTarget: true })
      if (admissionPin?.invalidated) throw Error('connection_changed')
      if (connections.credentialGeneration(fieldsTarget.id) !== fieldsCredGen) throw Error('connection_changed')
      if (!sameModelConfig(fresh, fieldsConfig)) throw Error('connection_changed')
    })

    let reasoningConfig: ModelConfig | undefined
    let reasoningCredGen: number | undefined
    if (reasoningTarget) {
      signal.throwIfAborted()
      const loadedReasoning = await loadAndPinConfig(reasoningTarget, 'reasoningConfig', 'reasoningFingerprint')
      reasoningConfig = loadedReasoning.config
      reasoningCredGen = loadedReasoning.credGen
      const guardedReasoningConfig = withDispatchGuards(reasoningTarget, reasoningConfig, reasoningCredGen)
      await check(guardedReasoningConfig, signal, async () => {
        if (admissionPin?.invalidated) throw Error('connection_changed')
        if (connections.credentialGeneration(reasoningTarget.id) !== reasoningCredGen) throw Error('connection_changed')
        const fresh = await connections.load(reasoningTarget, { allowHistoricalTarget: true })
        if (admissionPin?.invalidated) throw Error('connection_changed')
        if (connections.credentialGeneration(reasoningTarget.id) !== reasoningCredGen) throw Error('connection_changed')
        if (!sameModelConfig(fresh, reasoningConfig!)) throw Error('connection_changed')
      })
    }
    signal.throwIfAborted()
    const loadGuidance = () =>
      screenGuidance(durableStore.activeGuidance(job.inputs.projectId), containsSensitiveGuidanceIn)
    signal.throwIfAborted()
    // Only the reader can use scan positioning. It verifies the local installation and language digests
    // before handing any crop to Tesseract, and keeps the original block on failure.
    const tesseractDir = preparation.tesseractFolder
    const child = spawn(python, ['-u', resolve(scripts, 'reader.py')], {
      ...isolated, env: { ...isolated.env, FREE_SCAN_MARKS: '1', FREE_TESSERACT_DIR: tesseractDir },
    })
    const authorizeRole = async (callRole?: 'fields' | 'reasoning') => {
      if (admissionPin?.invalidated) throw Error('connection_changed')
      const activeTarget = callRole === 'reasoning' && reasoningTarget ? reasoningTarget : fieldsTarget
      const activeConfig = callRole === 'reasoning' && reasoningConfig ? reasoningConfig : fieldsConfig
      const activeCredGen = callRole === 'reasoning' && reasoningCredGen !== undefined ? reasoningCredGen : fieldsCredGen
      if (connections.credentialGeneration(activeTarget.id) !== activeCredGen) throw Error('connection_changed')
      // Recheck the pinned credential & CLI runtime BEFORE worker records a possible remote call.
      const loaded = await connections.load(activeTarget, { allowHistoricalTarget: true })
      if (admissionPin?.invalidated) throw Error('connection_changed')
      if (connections.credentialGeneration(activeTarget.id) !== activeCredGen) throw Error('connection_changed')
      if (!sameModelConfig(loaded, activeConfig)) throw Error('connection_changed')
      const current = withDispatchGuards(
        activeTarget,
        {
          ...loaded,
          ...(activeConfig.codexAccountPin ? { codexAccountPin: activeConfig.codexAccountPin } : {}),
          ...(activeConfig.claudeAccountPin ? { claudeAccountPin: activeConfig.claudeAccountPin } : {}),
        },
        activeCredGen,
      )
      if (current.providerId === 'codex-cli' && runtimeRoot) {
        await codexRuntime.ensureReady(signal)
      }
      return { current, activeTarget, activeCredGen }
    }
    return start(q, job, document, async (callRole) => {
      const { current, activeTarget, activeCredGen } = await authorizeRole(callRole)
      return (request, abort) => boundComplete(current, request, abort, undefined, async () => {
        if (admissionPin?.invalidated) throw Error('connection_changed')
        if (connections.credentialGeneration(activeTarget.id) !== activeCredGen) throw Error('connection_changed')
        const fresh = await connections.load(activeTarget, { allowHistoricalTarget: true })
        if (admissionPin?.invalidated) throw Error('connection_changed')
        if (connections.credentialGeneration(activeTarget.id) !== activeCredGen) throw Error('connection_changed')
        if (!sameModelConfig(fresh, current)) {
          throw Error('connection_changed')
        }
      })
    }, child, validator(document, q), {
      loadGuidance,
      reviewModels: verifiedReviewModels(preparation),
      tokenize: async (role, request, abort, running) => {
        const { current } = await authorizeRole(role)
        if (!running()) throw Error('cancelled')
        return tokenize(current, request, AbortSignal.any([abort, shutdown.signal]))
      },
      screenPreview: containsSensitiveGuidanceIn,
      onProgress: progress => engine.setLiveProgress(job.id, progress),
    })
  }, () => connections.getCodexAuthEpoch(), (t) => connections.snapshotConfig(t), () => connections.getClaudeAuthEpoch())
  connections.onExternalCredentialChange(connectionId => engine.invalidateConnectionPins(connectionId))
  const codexAuth = createCodexAuthController(
    () => resolveCodexLease(shutdown.signal),
    shutdown.signal,
    { onAuthChange: () => connections.bumpCodexAuthEpoch() },
  )
  codexAuthRef = codexAuth
  const app = new Workspace(
    q,
    library,
    connections,
    engine,
    new Reviews(q),
    (config, beforeRetry) => check(config, shutdown.signal, beforeRetry),
    render,
    (ocr, ocrModel) => pdf({ ocr, ocrModel }, ready),
    shutdown.signal,
    preparation,
    signal => listCodexModels(signal, resolveCodexLease),
    codexAuth,
    codexRuntime,
    boundComplete,
  )
  return app.call.bind(app)
}

async function main() {
  if (![profile, python, scripts, source].every(path => path && isAbsolute(path))) throw Error()
  mkdirSync(profile, { recursive: true, mode: 0o700 })
  const vault = access(profile, open)
  await vault.ready
  try { await serveRpc(process.stdin, process.stdout, vault.call, { onAbortDrain: () => shutdown.abort() }) }
  finally { vault.close() }
}

main().catch(() => { process.exitCode = 1 })
