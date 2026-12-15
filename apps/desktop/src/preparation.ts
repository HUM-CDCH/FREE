import { isDeepStrictEqual } from 'node:util'
import { download } from './download.ts'
import { models } from './models.ts'

type Status = {
  kind: keyof typeof models
  state: 'downloading' | 'ready' | 'cancelled' | 'failed'
  bytes: number
  total: number
}

export class Preparation {
  readonly #root: string
  readonly #transfer: typeof download
  #last: Status | null = null
  #active?: AbortController
  #pending = Promise.resolve()

  constructor(root: string, transfer: typeof download = download) {
    this.#root = root
    this.#transfer = transfer
  }

  get local() { return { root: this.#root, models } }
  read() { return this.#last && { ...this.#last } }
  cancel() { this.#active?.abort() }
  finish() { return this.#pending }

  start(raw: unknown) {
    const kind = (['layout', 'ocr'] as const).find(kind =>
      isDeepStrictEqual(raw, { kind, revision: models[kind].revision }))
    if (!kind) throw Error('invalid_request')
    if (this.#active) throw Error('download_busy')

    const { repo, revision, files } = models[kind]
    const assets = files.map(file => ({ ...file, repo, revision }))
    const total = assets.reduce((sum, file) => sum + file.size, 0)
    const status: Status = { kind, state: 'downloading', bytes: 0, total }
    const controller = new AbortController()
    this.#last = status
    this.#active = controller
    this.#pending = (async () => {
      const { signal } = controller
      try {
        await this.#transfer(this.#root, assets, signal, bytes => {
          if (this.#active === controller && !signal.aborted &&
              Number.isSafeInteger(bytes) && bytes > status.bytes && bytes <= total) status.bytes = bytes
        })
        signal.throwIfAborted()
        status.bytes = total
        status.state = 'ready'
      } catch {
        status.state = signal.aborted ? 'cancelled' : 'failed'
      } finally {
        this.#active = undefined
      }
    })()
  }
}
