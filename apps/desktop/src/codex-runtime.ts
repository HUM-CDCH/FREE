import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { statfs } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'
import { assertNoSymlinkChain, extractCodexTarGzStream } from './codex-archive.ts'
import {
  CODEX_RELEASE_SOURCE_LABEL,
  codexArchiveUrl,
  codexInstallDirName,
  codexOfferId,
  codexRequiredFreeBytes,
  isAllowedCodexDownloadUrl,
  resolveCodexRelease,
  type CodexTargetRelease,
} from './codex-release.ts'
import {
  verifyCodexFingerprints,
  verifyCodexPackageFull,
  type CodexVerifyFailureReason,
  type VerifiedCodexPackage,
} from './codex-verify.ts'
import { downloadVerifiedFile, type VerifiedFileDownloadOptions } from './download.ts'

export type CodexRuntimeState =
  | 'not_installed'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'update_required'
  | 'corrupted'
  | 'error'

export type CodexRuntimeErrorCode =
  | 'codex_not_installed'
  | 'codex_update_required'
  | 'codex_corrupted'
  | 'codex_unsupported_target'
  | 'codex_runtime_busy'
  | 'codex_offer_changed'
  | 'codex_download_failed'
  | 'codex_download_timeout'
  | 'codex_source_rejected'
  | 'codex_integrity_failed'
  | 'codex_archive_invalid'
  | 'codex_disk_full'
  | 'codex_unsafe_path'
  | 'codex_platform_blocked'
  | 'codex_remove_failed'

export type CodexRuntimePhase = 'download' | 'verify_archive' | 'extract' | 'publish' | 'verify' | 'remove'

export type CodexVerifyResult = {
  valid: boolean
  state: CodexRuntimeState
  errorCode?: CodexRuntimeErrorCode
}

export type CodexRemoveResult = {
  removed: boolean
}

export type CodexCancelResult = {
  cancelled: boolean
}

export type CodexRuntimeOffer = {
  id: string
  sourceLabel: string
  archiveBytes: number
  installedBytes: number
  requiredFreeBytes: number
  license: string
  ripgrepLicense: string
}

export type CodexRuntimeSnapshot = {
  state: CodexRuntimeState
  supported: boolean
  requiredVersion: string
  installedVersion?: string
  offer: CodexRuntimeOffer | null
  operation?: {
    phase: CodexRuntimePhase
    bytes: number
    total: number
    canCancel: boolean
  }
  partialBytes: number
  inUse: boolean
  devFallbackAvailable?: boolean
  errorCode?: CodexRuntimeErrorCode
}

export type CodexExecutableDescriptor = {
  command: string[]
  direct: boolean
  env?: Record<string, string>
}

export type CodexExecutableLease = {
  executable: CodexExecutableDescriptor
  release: () => void
}

export type CodexAcquireFailureCode =
  | 'codex_not_installed'
  | 'codex_update_required'
  | 'codex_corrupted'
  | 'codex_unsupported_target'
  | 'codex_unsafe_path'
  | 'codex_platform_blocked'
  | 'provider_unavailable'

export type CodexAcquireResult =
  | { ok: true; lease: CodexExecutableLease }
  | { ok: false; code: CodexAcquireFailureCode }

export type CodexRuntimeManagerOptions = {
  runtimeRoot?: string
  release?: CodexTargetRelease | null
  required?: boolean
  devFallback?: boolean
  send?: typeof fetch
  downloadImpl?: (options: VerifiedFileDownloadOptions) => Promise<void>
  statfsImpl?: (path: string) => Promise<{ bavail: number; bsize: number }>
  shutdown?: AbortSignal
  hasActiveCodexJob?: () => boolean
  hasActiveLogin?: () => boolean
  headerTimeoutMs?: number
  stallTimeoutMs?: number
}

const VERSION_DIR_PATTERN = /^(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)-([a-f0-9]{12})$/
const RETRYABLE_WIN_FS = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'])

function errnoCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined
}

function compareSemverDesc(a: string, b: string): number {
  const parse = (v: string) => {
    const [core, pre = ''] = v.split('-', 2)
    const parts = core.split('.').map((n) => Number.parseInt(n, 10) || 0)
    return { major: parts[0] ?? 0, minor: parts[1] ?? 0, patch: parts[2] ?? 0, pre }
  }
  const pa = parse(a)
  const pb = parse(b)
  if (pa.major !== pb.major) return pb.major - pa.major
  if (pa.minor !== pb.minor) return pb.minor - pa.minor
  if (pa.patch !== pb.patch) return pb.patch - pa.patch
  if (!pa.pre && pb.pre) return -1
  if (pa.pre && !pb.pre) return 1
  return pb.pre.localeCompare(pa.pre)
}

async function retryFsOp<T>(op: () => T, signal?: AbortSignal): Promise<T> {
  const delays = [50, 150, 400, 900, 1800]
  for (let i = 0; ; i++) {
    if (signal?.aborted) throw Error('cancelled')
    try {
      return op()
    } catch (error) {
      const code = errnoCode(error)
      if (!code || !RETRYABLE_WIN_FS.has(code) || i >= delays.length) throw error
      await new Promise<void>((resolveDelay, rejectDelay) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort)
          resolveDelay()
        }, delays[i])
        const onAbort = () => {
          clearTimeout(timer)
          rejectDelay(Error('cancelled'))
        }
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    }
  }
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(Error('cancelled'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(Error('cancelled'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

function mapVerifyReasonToError(reason: CodexVerifyFailureReason): CodexRuntimeErrorCode {
  switch (reason) {
    case 'missing': return 'codex_not_installed'
    case 'unsafe_path': return 'codex_unsafe_path'
    case 'permission_denied': return 'codex_platform_blocked'
    case 'io_error': return 'codex_download_failed'
    case 'manifest_invalid':
    case 'file_missing':
    case 'extra_file':
    case 'size_mismatch':
    case 'hash_mismatch':
    case 'fingerprint_changed':
      return 'codex_corrupted'
  }
}

function resolveDefaultRelease(): CodexTargetRelease | null {
  try {
    return resolveCodexRelease()
  } catch {
    return null
  }
}

type CodexVerifyResultInternal =
  | { ok: true; verified: VerifiedCodexPackage }
  | { ok: false; code: CodexAcquireFailureCode }

export class CodexRuntimeManager {
  readonly #rawRoot?: string
  readonly #release: CodexTargetRelease | null
  readonly #required: boolean
  readonly #devFallback: boolean
  readonly #send: typeof fetch
  readonly #downloadImpl: (options: VerifiedFileDownloadOptions) => Promise<void>
  readonly #statfsImpl: (path: string) => Promise<{ bavail: number; bsize: number }>
  readonly #shutdown?: AbortSignal
  readonly #hasActiveCodexJob: () => boolean
  readonly #hasActiveLogin: () => boolean
  readonly #headerTimeoutMs?: number
  readonly #stallTimeoutMs?: number

  #canonicalRoot?: string
  #rootUnsafe = false
  #state: CodexRuntimeState = 'not_installed'
  #installedVersion?: string
  #errorCode?: CodexRuntimeErrorCode
  #operation?: { phase: CodexRuntimePhase; bytes: number; total: number; canCancel: boolean }
  #verified: VerifiedCodexPackage | null = null

  // Concurrency guards:
  // - `#mutating` blocks concurrent install/remove/verify AND prevents acquireExecutable()
  //   from granting leases while the runtime tree is being replaced or deleted.
  // - `#activeController` is set only for cancellable ops (install, explicit verify).
  // - `#verifyAbort` is owned internally by `#verifyFlight` so one caller's abort never
  //   cancels another caller's verification; mutating ops cancel `#verifyAbort` cleanly.
  #mutating = false
  #activeController?: AbortController
  #activeOp: Promise<void> = Promise.resolve()
  #verifyFlight: Promise<CodexVerifyResultInternal> | null = null
  #verifyAbort: AbortController | null = null
  #activeSpawns = 0
  #pendingAcquires = 0
  #idleWaiters: Array<() => void> = []

  constructor(options: CodexRuntimeManagerOptions = {}) {
    this.#rawRoot = options.runtimeRoot?.trim() || undefined
    this.#release = options.release !== undefined ? options.release : resolveDefaultRelease()
    this.#required = options.required ?? process.env.FREE_CODEX_REQUIRED === '1'
    this.#devFallback = !this.#required && (options.devFallback ?? process.env.FREE_CODEX_DEV_FALLBACK === '1')
    this.#send = options.send ?? fetch
    this.#downloadImpl = options.downloadImpl ?? downloadVerifiedFile
    this.#statfsImpl = options.statfsImpl ?? (async (p) => {
      const s = await statfs(p)
      return { bavail: Number(s.bavail), bsize: Number(s.bsize) }
    })
    this.#shutdown = options.shutdown
    this.#hasActiveCodexJob = options.hasActiveCodexJob ?? (() => false)
    this.#hasActiveLogin = options.hasActiveLogin ?? (() => false)
    this.#headerTimeoutMs = options.headerTimeoutMs
    this.#stallTimeoutMs = options.stallTimeoutMs

    if (!this.#release) {
      this.#state = 'error'
      this.#errorCode = 'codex_unsupported_target'
    } else if (this.#rawRoot) {
      this.#initStateFromDiskQuick()
    }
  }

  get required(): boolean {
    return this.#required
  }

  get devFallback(): boolean {
    return this.#devFallback
  }

  get release(): CodexTargetRelease | null {
    return this.#release
  }

  isBusy(): boolean {
    return this.#mutating || !!this.#activeController || this.#state === 'downloading' || this.#state === 'verifying'
  }

  isInUse(): boolean {
    return this.#activeSpawns > 0 || this.#pendingAcquires > 0 || this.#hasActiveCodexJob() || this.#hasActiveLogin()
  }

  #notifyIfIdle(): void {
    if (this.#activeSpawns === 0 && this.#pendingAcquires === 0 && this.#idleWaiters.length > 0) {
      const waiters = this.#idleWaiters.splice(0)
      for (const w of waiters) w()
    }
  }

  private ensureCanonicalRoot(create: boolean): string | null {
    if (!this.#rawRoot || !isAbsolute(this.#rawRoot)) {
      this.#rootUnsafe = true
      return null
    }
    try {
      const existing = lstatSync(this.#rawRoot, { throwIfNoEntry: false })
      if (!existing) {
        if (!create) return null
        mkdirSync(this.#rawRoot, { recursive: true, mode: 0o700 })
      } else if (existing.isSymbolicLink() || !existing.isDirectory()) {
        this.#rootUnsafe = true
        return null
      }
      const real = realpathSync.native(this.#rawRoot)
      const realStat = lstatSync(real)
      if (realStat.isSymbolicLink() || !realStat.isDirectory()) {
        this.#rootUnsafe = true
        return null
      }
      this.#canonicalRoot = real
      this.#rootUnsafe = false
      return real
    } catch {
      this.#rootUnsafe = true
      return null
    }
  }

  private installDir(root: string): string {
    return join(root, codexInstallDirName(this.#release!))
  }

  private downloadsDir(root: string): string {
    return join(root, 'downloads')
  }

  private stagingDirRoot(root: string): string {
    return join(root, 'staging')
  }

  private archiveBaseName(): string {
    return `${this.#release!.archive.sha256.slice(0, 12)}.tar.gz`
  }

  private readPartialBytes(): number {
    if (!this.#release || !this.#canonicalRoot) return 0
    try {
      const dlDir = this.downloadsDir(this.#canonicalRoot)
      const fullPath = join(dlDir, this.archiveBaseName())
      const partPath = fullPath + '.part'
      const fullStat = lstatSync(fullPath, { throwIfNoEntry: false })
      if (fullStat && !fullStat.isSymbolicLink() && fullStat.isFile() && fullStat.nlink === 1) {
        return Math.min(fullStat.size, this.#release.archive.size)
      }
      const partStat = lstatSync(partPath, { throwIfNoEntry: false })
      if (partStat && !partStat.isSymbolicLink() && partStat.isFile() && partStat.nlink === 1) {
        return Math.min(partStat.size, this.#release.archive.size)
      }
    } catch {
      // ignore transient stat errors during polling
    }
    return 0
  }

  private findOtherInstalledVersions(root: string): Array<{ dirName: string; version: string }> {
    if (!this.#release) return []
    const expected = codexInstallDirName(this.#release)
    const found: Array<{ dirName: string; version: string }> = []
    try {
      for (const name of readdirSync(root)) {
        if (name === expected || name === 'downloads' || name === 'staging') continue
        const match = VERSION_DIR_PATTERN.exec(name)
        if (!match) continue
        const st = lstatSync(join(root, name), { throwIfNoEntry: false })
        if (st && !st.isSymbolicLink() && st.isDirectory()) {
          found.push({ dirName: name, version: match[1] })
        }
      }
    } catch {
      // ignore
    }
    return found.sort((a, b) => compareSemverDesc(a.version, b.version))
  }

  #initStateFromDiskQuick(): void {
    try {
      const root = this.ensureCanonicalRoot(false)
      if (!root) {
        if (this.#rootUnsafe) {
          this.#state = 'error'
          this.#errorCode = 'codex_unsafe_path'
        } else {
          this.#state = 'not_installed'
          this.#errorCode = undefined
        }
        return
      }
      const targetDir = this.installDir(root)
      const st = lstatSync(targetDir, { throwIfNoEntry: false })
      if (st && !st.isSymbolicLink() && st.isDirectory()) {
        this.#state = 'verifying'
        this.#installedVersion = this.#release!.version
        return
      }
      const others = this.findOtherInstalledVersions(root)
      if (others.length > 0) {
        this.#state = 'update_required'
        this.#installedVersion = others[0].version
        this.#errorCode = 'codex_update_required'
        return
      }
      this.#state = 'not_installed'
      this.#installedVersion = undefined
      this.#errorCode = undefined
    } catch {
      // Never allow constructor or quick disk inspect to throw and abort FREE startup.
      this.#state = 'error'
      this.#errorCode = 'codex_download_failed'
    }
  }

  private cleanupStagingAndOldVersions(root: string, removeOldVersions: boolean): void {
    if (this.#mutating) return
    // 1. Clean orphaned staging directories safely.
    try {
      const stagingRoot = this.stagingDirRoot(root)
      const st = lstatSync(stagingRoot, { throwIfNoEntry: false })
      if (st && !st.isSymbolicLink() && st.isDirectory()) {
        for (const name of readdirSync(stagingRoot)) {
          const child = join(stagingRoot, name)
          const cst = lstatSync(child, { throwIfNoEntry: false })
          if (cst && !cst.isSymbolicLink()) {
            try { rmSync(child, { recursive: true, force: true, maxRetries: 2 }) } catch { /* best-effort */ }
          }
        }
      }
    } catch { /* best-effort */ }

    if (!removeOldVersions) return

    // 2. Remove obsolete pinned version directories (only after current version is verified ready).
    for (const old of this.findOtherInstalledVersions(root)) {
      const oldPath = join(root, old.dirName)
      try { rmSync(oldPath, { recursive: true, force: true, maxRetries: 2 }) } catch { /* best-effort */ }
    }
  }

  snapshot(): CodexRuntimeSnapshot {
    const release = this.#release
    if (!release) {
      return {
        state: 'error',
        supported: false,
        requiredVersion: '',
        offer: null,
        partialBytes: 0,
        inUse: this.isInUse(),
        errorCode: 'codex_unsupported_target',
      }
    }
    const partialBytes = this.#state === 'ready' ? 0 : this.readPartialBytes()
    const offer: CodexRuntimeOffer = {
      id: codexOfferId(release),
      sourceLabel: CODEX_RELEASE_SOURCE_LABEL,
      archiveBytes: release.archive.size,
      installedBytes: release.archive.expandedSize,
      requiredFreeBytes: codexRequiredFreeBytes(release, partialBytes),
      license: release.licenses.codex,
      ripgrepLicense: release.licenses.ripgrep,
    }
    return {
      state: this.#state,
      supported: true,
      requiredVersion: release.version,
      ...(this.#installedVersion ? { installedVersion: this.#installedVersion } : {}),
      offer,
      ...(this.#operation ? { operation: { ...this.#operation } } : {}),
      partialBytes,
      inUse: this.isInUse(),
      ...(this.#devFallback && !this.#required ? { devFallbackAvailable: true } : {}),
      ...(this.#errorCode ? { errorCode: this.#errorCode } : {}),
    }
  }

  private async cancelAndAwaitVerifyFlight(): Promise<void> {
    if (!this.#verifyFlight) return
    this.#verifyAbort?.abort()
    await this.#verifyFlight.catch(() => {})
  }

  private async runFullVerification(
    callerSignal?: AbortSignal,
    options: { allowStateUpdate?: boolean } = {},
  ): Promise<CodexVerifyResultInternal> {
    const allowStateUpdate = options.allowStateUpdate ?? true
    if (callerSignal?.aborted) throw Error('cancelled')

    if (!this.#verifyFlight) {
      const internalAbort = new AbortController()
      const verifySignal = this.#shutdown
        ? AbortSignal.any([internalAbort.signal, this.#shutdown])
        : internalAbort.signal
      this.#verifyAbort = internalAbort

      const flight = (async (): Promise<CodexVerifyResultInternal> => {
        if (!this.#release) {
          if (allowStateUpdate && !this.#mutating) {
            this.#state = 'error'
            this.#errorCode = 'codex_unsupported_target'
          }
          return { ok: false, code: 'codex_unsupported_target' }
        }
        const root = this.ensureCanonicalRoot(false)
        if (!root) {
          if (this.#rootUnsafe) {
            if (allowStateUpdate && !this.#mutating) {
              this.#state = 'error'
              this.#errorCode = 'codex_unsafe_path'
            }
            return { ok: false, code: 'codex_unsafe_path' }
          }
          if (allowStateUpdate && !this.#mutating) {
            this.#verified = null
            this.#installedVersion = undefined
            this.#state = 'not_installed'
            this.#errorCode = undefined
          }
          return { ok: false, code: 'codex_not_installed' }
        }

        const targetDir = this.installDir(root)
        const res = await verifyCodexPackageFull(targetDir, this.#release, verifySignal, root)

        // Never overwrite state or clean staging if a mutating op started concurrently.
        if (this.#mutating || verifySignal.aborted) {
          return res.ok ? { ok: true, verified: res.verified } : { ok: false, code: 'provider_unavailable' }
        }

        if (res.ok) {
          this.#verified = res.verified
          this.#installedVersion = this.#release.version
          if (allowStateUpdate) {
            this.#state = 'ready'
            this.#errorCode = undefined
          }
          this.cleanupStagingAndOldVersions(root, true)
          return { ok: true, verified: res.verified }
        }

        this.#verified = null
        if (res.reason === 'missing') {
          const others = this.findOtherInstalledVersions(root)
          if (others.length > 0) {
            if (allowStateUpdate) {
              this.#installedVersion = others[0].version
              this.#state = 'update_required'
              this.#errorCode = 'codex_update_required'
            }
            return { ok: false, code: 'codex_update_required' }
          }
          if (allowStateUpdate) {
            this.#installedVersion = undefined
            this.#state = 'not_installed'
            this.#errorCode = undefined
          }
          return { ok: false, code: 'codex_not_installed' }
        }

        if (res.reason === 'io_error') {
          if (allowStateUpdate) {
            this.#state = 'error'
            this.#errorCode = 'codex_download_failed'
          }
          return { ok: false, code: 'provider_unavailable' }
        }

        if (res.reason === 'permission_denied') {
          if (allowStateUpdate) {
            this.#installedVersion = this.#release.version
            this.#state = 'error'
            this.#errorCode = 'codex_platform_blocked'
          }
          return { ok: false, code: 'codex_platform_blocked' }
        }

        const mapped = mapVerifyReasonToError(res.reason)
        if (allowStateUpdate) {
          this.#installedVersion = this.#release.version
          this.#state = mapped === 'codex_unsafe_path' ? 'error' : 'corrupted'
          this.#errorCode = mapped
        }
        return { ok: false, code: mapped === 'codex_unsafe_path' ? 'codex_unsafe_path' : 'codex_corrupted' }
      })()

      this.#verifyFlight = flight
      void flight.finally(() => {
        if (this.#verifyFlight === flight) {
          this.#verifyFlight = null
          this.#verifyAbort = null
        }
      })
    }

    return raceWithSignal(this.#verifyFlight, callerSignal)
  }

  async startupInspect(): Promise<void> {
    if (!this.#release || this.#mutating || this.#activeController) return
    const root = this.ensureCanonicalRoot(false)
    if (root && !this.#mutating && !this.#activeController) {
      this.cleanupStagingAndOldVersions(root, false)
    }
    if (this.#mutating || this.#activeController) return
    await this.runFullVerification(this.#shutdown, { allowStateUpdate: true }).catch(() => {})
  }

  install(params: { offerId: string; confirmed: boolean }): CodexRuntimeSnapshot {
    if (!this.#release) throw Error('codex_unsupported_target')
    if (params.confirmed !== true) throw Error('invalid_request')
    const expectedOfferId = codexOfferId(this.#release)
    if (params.offerId !== expectedOfferId) throw Error('codex_offer_changed')
    if (this.#mutating || this.#activeController) throw Error('codex_runtime_busy')
    // Only block install if Codex processes or an active login are currently using the binary;
    // queued jobs when Codex is missing/update_required/corrupted cannot run anyway.
    if (this.#activeSpawns > 0 || this.#pendingAcquires > 0 || this.#hasActiveLogin()) {
      throw Error('codex_runtime_busy')
    }

    const root = this.ensureCanonicalRoot(true)
    if (!root) {
      this.#state = 'error'
      this.#errorCode = 'codex_unsafe_path'
      throw Error('codex_unsafe_path')
    }

    const release = this.#release
    const controller = new AbortController()
    const signal = this.#shutdown ? AbortSignal.any([controller.signal, this.#shutdown]) : controller.signal
    this.#mutating = true
    this.#activeController = controller
    this.#verified = null
    this.#errorCode = undefined
    this.#state = 'downloading'
    this.#operation = { phase: 'download', bytes: this.readPartialBytes(), total: release.archive.size, canCancel: true }

    const task = (async () => {
      const downloadsDir = this.downloadsDir(root)
      const stagingRoot = this.stagingDirRoot(root)
      const stageDir = join(stagingRoot, randomUUID())
      let stageCreated = false
      let backupDir: string | undefined

      try {
        // Ensure no background startup/implicit verification is touching staging/ or root.
        await this.cancelAndAwaitVerifyFlight()
        if (signal.aborted) throw Error('cancelled')

        mkdirSync(downloadsDir, { recursive: true, mode: 0o700 })
        mkdirSync(stagingRoot, { recursive: true, mode: 0o700 })
        assertNoSymlinkChain(downloadsDir, root)
        assertNoSymlinkChain(stagingRoot, root)

        // Preflight disk space check (including available === 0).
        const partialBytes = this.readPartialBytes()
        const requiredFree = codexRequiredFreeBytes(release, partialBytes)
        try {
          const fsStats = await this.#statfsImpl(root)
          const available = fsStats.bavail * fsStats.bsize
          if (Number.isFinite(available) && available >= 0 && available < requiredFree) {
            throw Error('codex_disk_full')
          }
        } catch (err) {
          if (err instanceof Error && err.message === 'codex_disk_full') throw err
        }

        const archivePath = join(downloadsDir, this.archiveBaseName())
        const partialPath = archivePath + '.part'

        // 1. Download & SHA-256 verify archive from official GitHub Releases.
        await this.#downloadImpl({
          url: codexArchiveUrl(release),
          isAllowedUrl: isAllowedCodexDownloadUrl,
          destinationPath: archivePath,
          partialPath,
          size: release.archive.size,
          sha256: release.archive.sha256,
          signal,
          progress: (bytes) => {
            if (this.#activeController === controller) {
              this.#operation = { phase: 'download', bytes, total: release.archive.size, canCancel: true }
            }
          },
          send: this.#send,
          headerTimeoutMs: this.#headerTimeoutMs,
          stallTimeoutMs: this.#stallTimeoutMs,
        })

        if (signal.aborted) throw Error('cancelled')

        // 2. Streaming catalog-driven TAR extraction into isolated empty staging directory.
        this.#state = 'verifying'
        this.#operation = { phase: 'extract', bytes: 0, total: release.archive.expandedSize, canCancel: true }
        stageCreated = true
        try {
          await extractCodexTarGzStream(archivePath, stageDir, {
            catalog: release,
            signal,
            onProgress: (bytes, total) => {
              if (this.#activeController === controller) {
                this.#operation = { phase: 'extract', bytes, total, canCancel: true }
              }
            },
          })
        } catch (err) {
          if (signal.aborted || (err instanceof Error && err.message === 'cancelled')) throw Error('cancelled')
          const msg = err instanceof Error ? err.message : ''
          if (/SHA-256 mismatch|size mismatch/i.test(msg)) throw Error('codex_integrity_failed')
          if (/ENOSPC/i.test(msg) || errnoCode(err) === 'ENOSPC') throw Error('codex_disk_full')
          throw Error('codex_archive_invalid')
        }

        if (signal.aborted) throw Error('cancelled')

        // 3. Full verification of staged tree before atomic publish.
        this.#operation = { phase: 'verify_archive', bytes: release.archive.expandedSize, total: release.archive.expandedSize, canCancel: true }
        const stagedVerify = await verifyCodexPackageFull(stageDir, release, signal, root)
        if (!stagedVerify.ok) {
          throw Error(mapVerifyReasonToError(stagedVerify.reason))
        }

        if (signal.aborted) throw Error('cancelled')

        // 4. Atomic publication window (commit-point: non-cancellable once swap starts, with retry rollback).
        if (this.#activeController === controller) {
          this.#activeController = undefined
        }
        this.#operation = { phase: 'publish', bytes: release.archive.expandedSize, total: release.archive.expandedSize, canCancel: false }
        const finalDir = this.installDir(root)
        const existingFinal = lstatSync(finalDir, { throwIfNoEntry: false })
        if (existingFinal) {
          if (this.#activeSpawns > 0 || this.#pendingAcquires > 0) throw Error('codex_runtime_busy')
          backupDir = join(stagingRoot, `old-${randomUUID()}`)
          await retryFsOp(() => renameSync(finalDir, backupDir!))
        }
        const restoreBackup = async () => {
          if (!backupDir || !lstatSync(backupDir, { throwIfNoEntry: false })) return
          try {
            if (lstatSync(finalDir, { throwIfNoEntry: false })) {
              await retryFsOp(() => rmSync(finalDir, { recursive: true, force: true }))
            }
            await retryFsOp(() => renameSync(backupDir!, finalDir))
            backupDir = undefined
          } catch {
            // Best-effort restore; failure leaves error state for caller to repair.
          }
        }
        try {
          await retryFsOp(() => renameSync(stageDir, finalDir))
          stageCreated = false
        } catch (err) {
          await restoreBackup()
          throw err
        }

        // 5. Post-publish full verification; rollback backup if verification fails!
        const postVerify = await verifyCodexPackageFull(finalDir, release, undefined, root)
        if (!postVerify.ok) {
          await restoreBackup()
          throw Error(mapVerifyReasonToError(postVerify.reason))
        }

        this.#verified = postVerify.verified
        this.#installedVersion = release.version
        this.#state = 'ready'
        this.#errorCode = undefined
        this.#operation = undefined

        try { rmSync(archivePath, { force: true, maxRetries: 2 }) } catch { /* best-effort */ }
        try { rmSync(partialPath, { force: true, maxRetries: 2 }) } catch { /* best-effort */ }
        if (backupDir) {
          try { rmSync(backupDir, { recursive: true, force: true, maxRetries: 2 }) } catch { /* best-effort */ }
        }
        this.#mutating = false
        this.cleanupStagingAndOldVersions(root, true)
      } catch (error) {
        if (stageCreated) {
          try { rmSync(stageDir, { recursive: true, force: true, maxRetries: 2 }) } catch { /* best-effort */ }
        }
        this.#operation = undefined
        this.#mutating = false
        if (signal.aborted || (error instanceof Error && error.message === 'cancelled')) {
          this.#initStateFromDiskQuick()
          if (this.#state === 'verifying' && !this.#shutdown?.aborted) {
            await this.runFullVerification(this.#shutdown, { allowStateUpdate: true }).catch(() => {})
          }
          return
        }
        const code = this.#normalizeErrorCode(error)
        this.#errorCode = code
        if (code === 'codex_corrupted') {
          this.#state = 'corrupted'
        } else {
          this.#state = 'error'
        }
      } finally {
        this.#mutating = false
        if (this.#activeController === controller) {
          this.#activeController = undefined
        }
      }
    })()

    this.#activeOp = task.catch(() => {})
    return this.snapshot()
  }

  cancel(): CodexCancelResult {
    if (!this.#activeController) return { cancelled: false }
    this.#activeController.abort()
    return { cancelled: true }
  }

  async verify(signal?: AbortSignal): Promise<CodexVerifyResult> {
    if (!this.#release) throw Error('codex_unsupported_target')
    if (this.#mutating || this.#activeController) throw Error('codex_runtime_busy')

    const controller = new AbortController()
    const combined = signal
      ? (this.#shutdown ? AbortSignal.any([controller.signal, signal, this.#shutdown]) : AbortSignal.any([controller.signal, signal]))
      : (this.#shutdown ? AbortSignal.any([controller.signal, this.#shutdown]) : controller.signal)
    this.#activeController = controller
    const prevState = this.#state
    const prevError = this.#errorCode
    this.#state = 'verifying'
    this.#operation = { phase: 'verify', bytes: 0, total: this.#release.archive.expandedSize, canCancel: false }

    const run = (async () => {
      try {
        // Explicit verify invalidates any stale flight if cancelled by controller.
        const onCancel = () => this.#verifyAbort?.abort()
        controller.signal.addEventListener('abort', onCancel, { once: true })
        try {
          const res = await this.runFullVerification(combined, { allowStateUpdate: true })
          return {
            valid: res.ok,
            state: this.#state,
            ...(this.#errorCode ? { errorCode: this.#errorCode } : {}),
          }
        } finally {
          controller.signal.removeEventListener('abort', onCancel)
        }
      } catch (err) {
        if (combined.aborted || (err instanceof Error && err.message === 'cancelled')) {
          if (!this.#mutating) {
            this.#state = prevState
            this.#errorCode = prevError
          }
          throw Error('cancelled')
        }
        if (!this.#mutating) {
          this.#state = 'error'
          this.#errorCode = 'codex_download_failed'
        }
        throw err
      } finally {
        this.#operation = undefined
        if (this.#activeController === controller) this.#activeController = undefined
      }
    })()

    this.#activeOp = run.then(() => {}, () => {})
    return run
  }

  async remove(params: { confirmed: boolean }): Promise<CodexRemoveResult> {
    if (params.confirmed !== true) throw Error('invalid_request')
    if (this.#mutating || this.#activeController || this.isInUse()) {
      throw Error('codex_runtime_busy')
    }
    const root = this.ensureCanonicalRoot(false)
    if (!root) {
      if (this.#rootUnsafe) throw Error('codex_unsafe_path')
      this.#verified = null
      this.#installedVersion = undefined
      this.#state = 'not_installed'
      this.#errorCode = undefined
      return { removed: false }
    }

    // Lock out acquireExecutable() and invalidate cached verification BEFORE first await.
    this.#mutating = true
    this.#verified = null
    this.#operation = { phase: 'remove', bytes: 0, total: 1, canCancel: false }

    const run = (async () => {
      let removedAny = false
      try {
        await this.cancelAndAwaitVerifyFlight()
        if (this.isInUse()) throw Error('codex_runtime_busy')

        const names = readdirSync(root)
        for (const name of names) {
          const isManaged =
            name === 'downloads' ||
            name === 'staging' ||
            VERSION_DIR_PATTERN.test(name)
          if (!isManaged) continue
          const target = join(root, name)
          const st = lstatSync(target, { throwIfNoEntry: false })
          if (!st || st.isSymbolicLink()) continue
          await retryFsOp(() => rmSync(target, { recursive: true, force: true }))
          removedAny = true
        }
        this.#verified = null
        this.#installedVersion = undefined
        this.#state = 'not_installed'
        this.#errorCode = undefined
        return { removed: removedAny }
      } catch (error) {
        if (error instanceof Error && error.message === 'codex_runtime_busy') throw error
        this.#errorCode = 'codex_remove_failed'
        this.#state = 'error'
        throw Error('codex_remove_failed')
      } finally {
        this.#operation = undefined
        this.#mutating = false
      }
    })()

    this.#activeOp = run.then(() => {}, () => {})
    return run
  }

  /**
   * Resolves & verifies Codex executable and acquires an in-process spawn lease
   * that blocks `remove()` until the spawned child has exited.
   */
  async acquireExecutable(signal?: AbortSignal): Promise<CodexAcquireResult> {
    if (signal?.aborted) throw Error('cancelled')
    if (this.#mutating) return { ok: false, code: 'provider_unavailable' }
    if (!this.#release) {
      if (this.#devFallback) return { ok: true, lease: this.#makeLease({ command: ['codex'], direct: false }) }
      return { ok: false, code: 'codex_unsupported_target' }
    }

    this.#pendingAcquires += 1
    try {
      const root = this.ensureCanonicalRoot(false)
      if (root && this.#verified) {
        const fast = verifyCodexFingerprints(this.#verified, this.#release, root)
        if (fast.ok) {
          if (this.#mutating) return { ok: false, code: 'provider_unavailable' }
          return { ok: true, lease: this.#makeLease(this.#buildDescriptor(this.#verified)) }
        }
        // Fingerprint changed or missing dir -> invalidate and fall through to full async verify.
        this.#verified = null
      }

      const full = await this.runFullVerification(signal, { allowStateUpdate: !this.#mutating && !this.#activeController })
      if (signal?.aborted) throw Error('cancelled')
      if (this.#mutating) return { ok: false, code: 'provider_unavailable' }

      if (full.ok) {
        return { ok: true, lease: this.#makeLease(this.#buildDescriptor(full.verified)) }
      }

      if (full.code === 'codex_not_installed' && this.#devFallback) {
        return { ok: true, lease: this.#makeLease({ command: ['codex'], direct: false }) }
      }
      return { ok: false, code: full.code }
    } finally {
      this.#pendingAcquires = Math.max(0, this.#pendingAcquires - 1)
      this.#notifyIfIdle()
    }
  }

  /**
   * Lightweight pre-check called inside Engine/worker `authorize()` BEFORE
   * `q.calling()` so missing/outdated/corrupted runtime never records an
   * uncertain model call.
   */
  async ensureReady(signal?: AbortSignal): Promise<void> {
    const res = await this.acquireExecutable(signal)
    if (!res.ok) throw Error(res.code)
    res.lease.release()
  }

  async drain(): Promise<void> {
    this.#activeController?.abort()
    this.#verifyAbort?.abort()
    await this.#activeOp.catch(() => {})
    await this.#verifyFlight?.catch(() => {})
    if (this.#activeSpawns > 0 || this.#pendingAcquires > 0) {
      await new Promise<void>((resolve) => {
        this.#idleWaiters.push(resolve)
      })
    }
  }

  finish(): Promise<void> {
    return this.#activeOp
  }

  #buildDescriptor(verified: VerifiedCodexPackage): CodexExecutableDescriptor {
    const pathEntries = [verified.pathDirPath, process.env.PATH].filter((v): v is string => !!v)
    return {
      command: [verified.entrypointPath, '--listen', 'stdio://'],
      direct: true,
      env: { PATH: pathEntries.join(delimiter) },
    }
  }

  #makeLease(executable: CodexExecutableDescriptor): CodexExecutableLease {
    this.#activeSpawns += 1
    let released = false
    return {
      executable,
      release: () => {
        if (released) return
        released = true
        this.#activeSpawns = Math.max(0, this.#activeSpawns - 1)
        this.#notifyIfIdle()
      },
    }
  }

  #normalizeErrorCode(error: unknown): CodexRuntimeErrorCode {
    if (error instanceof Error) {
      const msg = error.message as CodexRuntimeErrorCode
      if (
        msg === 'codex_not_installed' ||
        msg === 'codex_update_required' ||
        msg === 'codex_corrupted' ||
        msg === 'codex_unsupported_target' ||
        msg === 'codex_runtime_busy' ||
        msg === 'codex_offer_changed' ||
        msg === 'codex_download_failed' ||
        msg === 'codex_download_timeout' ||
        msg === 'codex_source_rejected' ||
        msg === 'codex_integrity_failed' ||
        msg === 'codex_archive_invalid' ||
        msg === 'codex_disk_full' ||
        msg === 'codex_unsafe_path' ||
        msg === 'codex_platform_blocked' ||
        msg === 'codex_remove_failed'
      ) {
        return msg
      }
      const code = errnoCode(error)
      if (code === 'ENOSPC') return 'codex_disk_full'
      if (code === 'EACCES' || code === 'ENOEXEC') return 'codex_platform_blocked'
    }
    return 'codex_download_failed'
  }
}
