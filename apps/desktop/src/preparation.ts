import { lstatSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { destination, download } from './download.ts'
import { models } from './models.ts'

type Install = (folder: string, spec: string, signal: AbortSignal) => Promise<void>
type Status = {
  kind: keyof typeof models | 'cuda'
  state: 'downloading' | 'ready' | 'cancelled' | 'failed'
  bytes: number
  total: number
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
  #last: Status | null = null
  #active?: AbortController
  #pending = Promise.resolve()

  constructor(root: string, transfer: typeof download = download, descriptor?: string, install?: Install) {
    this.#root = root
    this.#transfer = transfer
    this.#cuda = component(root, descriptor, install)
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

  get local() { return { root: this.#root, models } }
  read() { return this.#last && { ...this.#last } }
  cancel() { this.#active?.abort() }
  finish() { return this.#pending }

  start(raw: unknown) {
    const choices = { ...models, cuda: this.#cuda }
    const kind = (['layout', 'ocr', 'cuda'] as const).find(kind =>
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
          await gpu.install(gpu.locate().folder, gpu.spec, signal)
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
}
