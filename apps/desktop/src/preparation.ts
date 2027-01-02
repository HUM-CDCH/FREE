import { constants, lstatSync, readdirSync, rmdirSync, rmSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { AcceleratorSlot } from './accelerator-slot.ts'
import { destination, download, verifiedAsset } from './download.ts'
import { COMPONENT_KINDS as allKinds, models } from './models.ts'
import { rapidocr } from './rapidocr.ts'

type FileComponent = keyof typeof models | 'rapidocr'

function componentFiles(kind: FileComponent) {
  const descriptor = kind === 'rapidocr' ? rapidocr : models[kind]
  if (!descriptor) throw Error('invalid_request')
  return descriptor
}

type Install = (folder: string, spec: string, signal: AbortSignal) => Promise<void>
type VerifyCuda = (folder: string, spec: string, signal: AbortSignal) => Promise<boolean>

export type ComponentKind = typeof allKinds[number]
export type QueueItemStatus = {
  kind: ComponentKind
  state: 'pending' | 'downloading' | 'ready' | 'cancelled' | 'failed'
  bytes: number
  total: number
}
export type Status = {
  kind: ComponentKind
  state: 'downloading' | 'ready' | 'cancelled' | 'failed'
  bytes: number
  total: number
  overallBytes?: number
  overallTotal?: number
  queue?: QueueItemStatus[]
}
export type ComponentInventory = {
  kind: ComponentKind
  repo: string
  revision: string
  size: number
  expanded?: number
  installed: boolean
  partialBytes: number
  verified?: boolean
}

/** Return the repository directory, even if the package only contains nested files. */
export function modelFolder(root: string, kind: FileComponent): string {
  const { repo, revision, files } = componentFiles(kind)
  const first = files[0]
  return dirname(destination(root, { ...first, repo, revision, name: first.name.split('/')[0] }, false))
}

// The sidecar admits one closed repository per revision. Only descend into pinned
// directories, never a link or an unexpected subtree. File hashes are checked separately.
function closedSnapshot(folder: string, files: readonly { name: string }[]): boolean {
  if (readdirSync(dirname(folder)).length !== 1) return false
  const dirs = new Map<string, Set<string>>()
  for (const { name } of files) {
    let path = folder
    for (const part of name.split('/')) {
      if (!dirs.has(path)) dirs.set(path, new Set())
      dirs.get(path)!.add(part)
      path = join(path, part)
    }
  }
  for (const [path, expected] of dirs) {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return false
    const names = readdirSync(path).filter(name => !name.endsWith('.part'))
    if (names.length !== expected.size || names.some(name => !expected.has(name))) return false
  }
  return true
}

function component(root: string, spec?: string, install?: Install) {
  if (!spec || typeof install !== 'function' || !isAbsolute(root) ||
      process.arch !== 'x64' || !['win32', 'linux'].includes(process.platform)) return
  const target = process.platform === 'win32' ? 'win-amd64-cpython-313' : 'linux-x86_64-cpython-313'
  const hash = z.string().regex(/^[a-f0-9]{64}$/)
  const safe = (s: string) => !s.includes('..') && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(s)
  const slug = /^\w(?:[\w.-]*\w)?$/
  try {
    const { repo, revision, name, size, sha256, tree, expanded } = z.strictObject({
      format: z.literal('free-cuda-1'), target: z.literal(target), tree: hash, lock: hash, sha256: hash,
      size: z.int().positive(), expanded: z.int().positive(), revision: z.string().regex(/^[a-f0-9]{40}$/),
      repo: z.string().refine(value => {
        const parts = value.split('/')
        return parts.length === 2 && parts.every(p => p.length <= 96 && slug.test(p) && safe(p) && !p.includes('--'))
      }),
      name: z.string().max(240).regex(/^\w[\w.-]*\.zip$/).refine(safe),
    }).parse(JSON.parse(spec))
    if (!Number.isSafeInteger(size + expanded)) return
    const asset = { name, size, sha256, repo, revision }
    const locate = () => {
      const folder = dirname(destination(root, asset, false))
      const site = lstatSync(join(folder, tree), { throwIfNoEntry: false })
      if (site && !site.isDirectory()) throw Error()
      return { folder, installed: !!site }
    }
    return { spec, repo, revision, expanded, files: [asset], install, locate }
  } catch { return }
}

export class Preparation {
  readonly #root: string
  readonly #transfer: typeof download
  readonly #cuda: ReturnType<typeof component>
  readonly #verifyCuda?: VerifyCuda
  readonly #acceleratorSlot?: AcceleratorSlot
  #last: Status | null = null
  #active?: AbortController
  #pending = Promise.resolve()

  constructor(
    root: string,
    transfer: typeof download = download,
    descriptor?: string,
    install?: Install,
    verifyCuda?: VerifyCuda,
    acceleratorSlot?: AcceleratorSlot,
  ) {
    this.#root = root
    this.#transfer = transfer
    this.#cuda = component(root, descriptor, install)
    this.#verifyCuda = verifyCuda
    this.#acceleratorSlot = acceleratorSlot
  }

  get runtime() {
    if (!this.#cuda || (this.#last?.kind === 'cuda' && this.#last.state === 'downloading')) return null
    try {
      const { folder, installed } = this.#cuda.locate()
      return installed ? { folder, spec: this.#cuda.spec } : null
    } catch { return null }
  }

  get cuda() {
    if (!this.#cuda) return null
    const { repo, revision, expanded, files } = this.#cuda
    return { repo, revision, size: files[0].size, expanded, installed: !!this.runtime }
  }

  private get choices() { return { ...models, rapidocr, cuda: this.#cuda } }
  get local() { return { root: this.#root, models } }
  read(): Status | null {
    if (!this.#last) return null
    return {
      ...this.#last,
      ...(this.#last.queue ? { queue: this.#last.queue.map(item => ({ ...item })) } : {}),
    }
  }
  cancel() { this.#active?.abort() }
  finish() { return this.#pending }

  private inspectModel(kind: FileComponent): ComponentInventory {
    const { repo, revision, files } = componentFiles(kind)
    const size = files.reduce((sum, file) => sum + file.size, 0)
    let installed = false, partialBytes = 0
    try {
      const folder = modelFolder(this.#root, kind)
      const folderStat = lstatSync(folder, { throwIfNoEntry: false })
      if (folderStat?.isDirectory()) {
        let complete = closedSnapshot(folder, files)
        for (const file of files) {
          const path = destination(this.#root, { ...file, repo, revision }, false)
          const st = lstatSync(path, { throwIfNoEntry: false })
          const ok = !!(st && st.isFile() && st.nlink === 1 && st.size === file.size)
          if (!ok) complete = false
          if (ok) {
            partialBytes += file.size
          } else {
            const pst = lstatSync(path + '.part', { throwIfNoEntry: false })
            const fileBytes = st && st.isFile() && st.nlink === 1 ? Math.min(st.size, file.size) : 0
            const partBytes = pst && pst.isFile() && pst.nlink === 1 ? Math.min(pst.size, file.size) : 0
            partialBytes += Math.max(fileBytes, partBytes)
          }
        }
        installed = complete
      }
    } catch {
      installed = false
      partialBytes = 0
    }
    return { kind, repo, revision, size, installed, partialBytes }
  }

  private async verifiedFolder(kind: FileComponent, signal: AbortSignal) {
    signal.throwIfAborted()
    const { repo, revision, files } = componentFiles(kind)
    const folder = modelFolder(this.#root, kind)
    if (!closedSnapshot(folder, files)) return
    const noFollow = constants.O_NOFOLLOW ?? 0
    for (const file of files) {
      signal.throwIfAborted()
      const asset = { ...file, repo, revision }
      const filePath = destination(this.#root, asset, false)
      const lst = lstatSync(filePath, { throwIfNoEntry: false })
      if (!lst || !lst.isFile() || lst.nlink !== 1 || lst.size !== file.size) return
      await using handle = await open(filePath, constants.O_RDONLY | noFollow)
      const st = await handle.stat()
      if (st.ino !== lst.ino || st.dev !== lst.dev || !await verifiedAsset(handle, asset, signal)) return
      const current = lstatSync(destination(this.#root, asset, false))
      if (!current.isFile() || current.nlink !== 1 || current.size !== st.size ||
          current.dev !== st.dev || current.ino !== st.ino || current.ctimeMs !== st.ctimeMs) return
    }
    signal.throwIfAborted()
    return closedSnapshot(folder, files) ? folder : undefined
  }

  // Check again for each reader, independently of any unrelated download in progress.
  async verifiedRapidocrFolder(signal: AbortSignal) {
    try {
      return await this.verifiedFolder('rapidocr', signal)
    } catch {
      signal.throwIfAborted()
      return undefined
    }
  }

  inventory(): ComponentInventory[] {
    const result: ComponentInventory[] = []
    for (const kind of allKinds) {
      if (kind === 'cuda') {
        if (!this.#cuda) continue
        const { repo, revision, expanded, files } = this.#cuda
        const size = files[0].size
        const installed = !!this.runtime
        let partialBytes = 0
        try {
          const zipPath = destination(this.#root, { ...files[0], repo, revision }, false)
          const st = lstatSync(zipPath, { throwIfNoEntry: false })
          const pst = lstatSync(zipPath + '.part', { throwIfNoEntry: false })
          if (installed) partialBytes = size
          else if (st && st.isFile() && st.nlink === 1) partialBytes = Math.min(st.size, size)
          else if (pst && pst.isFile() && pst.nlink === 1) partialBytes = Math.min(pst.size, size)
        } catch { partialBytes = 0 }
        result.push({ kind, repo, revision, size, expanded, installed, partialBytes })
      } else {
        result.push(this.inspectModel(kind))
      }
    }
    return result
  }

  verify(kind: ComponentKind, signal?: AbortSignal): Promise<{ kind: ComponentKind; valid: boolean }> {
    const choices = this.choices
    if (!allKinds.includes(kind) || !choices[kind]) throw Error('invalid_request')
    if (this.#active) throw Error('download_busy')
    const slotRelease = kind === 'cuda' && this.#acceleratorSlot ? this.#acceleratorSlot.tryAcquire() : undefined
    if (kind === 'cuda' && this.#acceleratorSlot && !slotRelease) throw Error('download_busy')

    const controller = new AbortController()
    const combined = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
    this.#active = controller

    const run = (async (): Promise<{ kind: ComponentKind; valid: boolean }> => {
      try {
        combined.throwIfAborted()
        if (kind === 'cuda') {
          const cuda = this.#cuda!
          const { folder, installed } = cuda.locate()
          if (!installed) return { kind, valid: false }
          if (!this.#verifyCuda) return { kind, valid: false }
          const valid = await this.#verifyCuda(folder, cuda.spec, combined)
          combined.throwIfAborted()
          return { kind, valid }
        }
        const folder = await this.verifiedFolder(kind, combined)
        return { kind, valid: !!folder }
      } catch {
        if (combined.aborted) throw Error('cancelled')
        return { kind, valid: false }
      } finally {
        slotRelease?.()
        if (this.#active === controller) this.#active = undefined
      }
    })()

    this.#pending = run.then(() => {}, () => {})
    return run
  }

  remove(kind: ComponentKind): void {
    const choices = this.choices
    if (!allKinds.includes(kind) || !choices[kind]) throw Error('invalid_request')
    if (this.#active) throw Error('download_busy')
    const slotRelease = kind === 'cuda' && this.#acceleratorSlot ? this.#acceleratorSlot.tryAcquire() : undefined
    if (kind === 'cuda' && this.#acceleratorSlot && !slotRelease) throw Error('download_busy')
    try {
      const choice = choices[kind]!
      let folder: string
      try {
        folder = kind === 'cuda'
          ? dirname(destination(this.#root, { ...choice.files[0], repo: choice.repo, revision: choice.revision }, false))
          : modelFolder(this.#root, kind)
      } catch {
        throw Error('save_failed')
      }
      const stat = lstatSync(folder, { throwIfNoEntry: false })
      if (stat && !stat.isDirectory()) throw Error('save_failed')
      if (stat) {
        try {
          if (kind === 'rapidocr') {
            // Remove only the confirmed component, even if an unrelated file appeared after inspection.
            const wheel = join(folder, rapidocr.files[0].name)
            for (const file of [wheel, wheel + '.part']) {
              const entry = lstatSync(file, { throwIfNoEntry: false })
              if (!entry) continue
              if (!entry.isFile() || entry.nlink !== 1) throw Error()
              rmSync(file)
            }
            if (!readdirSync(folder).length) rmdirSync(folder)
          } else {
            rmSync(folder, { recursive: true, force: true, maxRetries: 3 })
          }
          const revDir = dirname(folder)
          const revStat = lstatSync(revDir, { throwIfNoEntry: false })
          if (revStat?.isDirectory() && readdirSync(revDir).length === 0) rmdirSync(revDir)
        } catch {
          throw Error('save_failed')
        }
      }
      if (this.#last && (this.#last.kind === kind || this.#last.queue?.some(item => item.kind === kind))) {
        this.#last = null
      }
    } finally {
      slotRelease?.()
    }
  }

  start(raw: unknown) {
    const choices = this.choices
    const kind = allKinds.find(kind =>
      choices[kind] && isDeepStrictEqual(raw, { kind, revision: choices[kind].revision }))
    if (!kind) throw Error('invalid_request')
    if (this.#active) throw Error('download_busy')

    const choice = choices[kind]!
    const { repo, revision, files } = choice
    const gpu = 'install' in choice ? choice : null
    const assets = files.map(file => ({ ...file, repo, revision }))
    const total = assets.reduce((sum, file) => sum + file.size, 0)
    const status: Status = { kind, state: 'downloading', bytes: 0, total }
    const controller = new AbortController()
    this.#last = status
    this.#active = controller
    this.#pending = (async () => {
      const { signal } = controller
      try {
        gpu?.locate()
        await this.#transfer(this.#root, assets, signal, bytes => {
          if (this.#active === controller && !signal.aborted &&
              Number.isSafeInteger(bytes) && bytes > status.bytes && bytes <= total) status.bytes = bytes
        })
        signal.throwIfAborted()
        status.bytes = total
        if (gpu) {
          const runInstall = () => gpu.install(gpu.locate().folder, gpu.spec, signal)
          await (this.#acceleratorSlot ? this.#acceleratorSlot.run(runInstall, signal) : runInstall())
          signal.throwIfAborted()
          if (!gpu.locate().installed) throw Error()
        }
        status.state = 'ready'
      } catch {
        status.state = signal.aborted ? 'cancelled' : 'failed'
      } finally {
        this.#active = undefined
      }
    })()
  }

  startBatch(raw: unknown) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.getPrototypeOf(raw) !== Object.prototype)
      throw Error('invalid_request')
    const keys = Object.keys(raw)
    if (keys.length !== 1 || keys[0] !== 'items') throw Error('invalid_request')
    const items = (raw as { items: unknown }).items
    if (!Array.isArray(items) || !items.length) throw Error('invalid_request')

    const choices = this.choices
    const seen = new Set<ComponentKind>()
    const plan = items.map(entry => {
      const kind = allKinds.find(k =>
        choices[k] && isDeepStrictEqual(entry, { kind: k, revision: choices[k]!.revision }))
      if (!kind || seen.has(kind)) throw Error('invalid_request')
      seen.add(kind)
      const choice = choices[kind]!
      const { repo, revision, files } = choice
      const gpu = 'install' in choice ? choice : null
      const assets = files.map(file => ({ ...file, repo, revision }))
      const total = assets.reduce((sum, file) => sum + file.size, 0)
      return { kind, gpu, assets, total }
    })
    if (this.#active) throw Error('download_busy')

    const queue: QueueItemStatus[] = plan.map(({ kind, total }) => ({ kind, state: 'pending', bytes: 0, total }))
    const overallTotal = queue.reduce((sum, item) => sum + item.total, 0)
    const status: Status = {
      kind: plan[0].kind,
      state: 'downloading',
      bytes: 0,
      total: plan[0].total,
      overallBytes: 0,
      overallTotal,
      queue,
    }
    const controller = new AbortController()
    this.#last = status
    this.#active = controller
    this.#pending = (async () => {
      const { signal } = controller
      let index = 0
      let completed = 0
      try {
        for (let i = 0; i < plan.length; i++) {
          index = i
          const step = plan[i]
          const item = queue[i]
          item.state = 'downloading'
          status.kind = step.kind
          status.bytes = 0
          status.total = step.total
          step.gpu?.locate()
          await this.#transfer(this.#root, step.assets, signal, bytes => {
            if (this.#active === controller && !signal.aborted &&
                Number.isSafeInteger(bytes) && bytes > item.bytes && bytes <= step.total) {
              item.bytes = bytes
              status.bytes = bytes
              status.overallBytes = completed + bytes
            }
          })
          signal.throwIfAborted()
          item.bytes = step.total
          status.bytes = step.total
          completed += step.total
          status.overallBytes = completed
          if (step.gpu) {
            const runInstall = () => step.gpu!.install(step.gpu!.locate().folder, step.gpu!.spec, signal)
            await (this.#acceleratorSlot ? this.#acceleratorSlot.run(runInstall, signal) : runInstall())
            signal.throwIfAborted()
            if (!step.gpu.locate().installed) throw Error()
          }
          item.state = 'ready'
        }
        status.state = 'ready'
      } catch {
        const cancelled = signal.aborted
        queue[index].state = cancelled ? 'cancelled' : 'failed'
        for (let j = index + 1; j < queue.length; j++) queue[j].state = 'cancelled'
        status.state = cancelled ? 'cancelled' : 'failed'
      } finally {
        this.#active = undefined
      }
    })()
  }
}
