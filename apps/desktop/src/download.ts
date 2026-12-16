import { createHash } from 'node:crypto'
import { constants, lstatSync, mkdirSync, renameSync } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { isAbsolute, join, normalize, parse, sep } from 'node:path'

export type Asset = { repo: string; revision: string; name: string; size: number; sha256: string }

export function destination(root: string, asset: Asset, create = true) {
  const names = asset.name.split('/')
  const repo = asset.repo.split('/')
  if (!isAbsolute(root) || repo.length !== 2 || [...repo, asset.revision, ...names].some(
    s => !/^[\w.-]+$/.test(s) || s.endsWith('.'))) throw Error()
  // Checking an optional executable site must include the ancestors of the cache.
  let folder = create ? root : parse(root).root
  const parents = create ? [''] : normalize(root).slice(folder.length).split(sep)
  for (const component of [...parents, asset.revision, repo.join('--'), ...names.slice(0, -1)]) {
    folder = join(folder, component)
    const stat = lstatSync(folder, { throwIfNoEntry: false })
    if (stat && !stat.isDirectory()) throw Error()
    if (!stat && create) mkdirSync(folder, { mode: 0o700 })
  }
  return join(folder, names.at(-1)!)
}

function regular(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error()
  return stat
}

// Read back the entire file from disk, including bytes left by a previous process.
async function verified(file: FileHandle, asset: Asset, signal: AbortSignal) {
  const stat = await file.stat()
  if (!stat.isFile() || stat.nlink !== 1) throw Error()
  if (stat.size !== asset.size) return false
  const hash = createHash('sha256')
  const chunk = Buffer.allocUnsafe(Math.min(asset.size, 1024 * 1024))
  for (let at = 0; at < asset.size;) {
    signal.throwIfAborted()
    const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, asset.size - at), at)
    if (!bytesRead) throw Error()
    hash.update(chunk.subarray(0, bytesRead))
    at += bytesRead
  }
  return hash.digest('hex') === asset.sha256
}

async function request(asset: Asset, offset: number, signal: AbortSignal, send: typeof fetch) {
  let url = new URL('https://huggingface.co/' + asset.repo + '/resolve/' + asset.revision + '/' + asset.name)
  const headers = new Headers({ 'Accept-Encoding': 'identity' })
  if (offset) headers.set('Range', 'bytes=' + offset + '-')
  for (let hops = 0; hops <= 5; hops++) {
    signal.throwIfAborted()
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        !/(^|\.)(hf|huggingface)\.co$/.test(url.hostname)) throw Error()
    const response = await send(url.href, { signal, redirect: 'manual', credentials: 'omit', headers })
    if (![301, 302, 303, 307, 308].includes(response.status)) return response
    await response.body?.cancel()
    const location = response.headers.get('location')
    if (!location) throw Error()
    url = new URL(location, url)
  }
  throw Error()
}

async function receive(file: FileHandle, asset: Asset, offset: number, response: Response,
                       signal: AbortSignal, report: (n: number) => void) {
  const { headers, status } = response
  const reader = response.body?.getReader()
  const cancel = () => { void reader?.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    // The request may have spent minutes waiting while the part was open.
    if ((await file.stat()).nlink !== 1) throw Error()
    if (status === 416 && offset) await file.truncate(0)
    const range = headers.get('content-range'), length = headers.get('content-length')
    if (!reader || response.redirected || (headers.get('content-encoding') ?? 'identity').toLowerCase() !== 'identity') throw Error()
    if (status === 200 && range === null) offset = 0
    else if (status !== 206 || !offset || range !== 'bytes ' + offset + '-' + (asset.size - 1) + '/' + asset.size) throw Error()
    if (length !== null && (!/^\d+$/.test(length) || Number(length) !== asset.size - offset)) throw Error()
    if (!offset) await file.truncate(0)
    for (;;) {
      const { value, done } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      if (value.byteLength > asset.size - offset) throw Error()
      for (let at = 0; at < value.length;) {
        const { bytesWritten } = await file.write(value, at, value.length - at, offset)
        if (!bytesWritten) throw Error()
        at += bytesWritten
        offset += bytesWritten
      }
      if (offset < asset.size) report(offset)
    }
    if (offset !== asset.size) throw Error()
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
  }
}

export async function download(root: string, files: readonly Asset[], signal: AbortSignal,
                               progress: (bytes: number) => void, send: typeof fetch = fetch): Promise<void> {
  try {
    signal.throwIfAborted()
    if (!files.length) progress(0)
    let complete = 0
    const noFollow = constants.O_NOFOLLOW ?? 0
    for (const asset of files) {
      signal.throwIfAborted()
      if (!Number.isSafeInteger(asset.size) || asset.size <= 0 || !Number.isSafeInteger(complete + asset.size) ||
          !/^[0-9a-f]{64}$/.test(asset.sha256)) throw Error()
      const path = destination(root, asset), partial = path + '.part'
      const final = regular(path)
      let ready = false
      if (final?.size === asset.size) {
        await using existing = await open(path, constants.O_RDONLY | noFollow)
        ready = await verified(existing, asset, signal)
      }
      if (!ready) {
        const previous = regular(partial)
        const flags = constants.O_RDWR | noFollow | (previous ? 0 : constants.O_CREAT | constants.O_EXCL)
        const file = await open(partial, flags, 0o600)
        let identity
        try {
          identity = await file.stat()
          if (!await verified(file, asset, signal)) {
            const offset = identity.size < asset.size ? identity.size : 0
            const response = await request(asset, offset, signal, send)
            await receive(file, asset, offset, response, signal, n => progress(complete + n))
            if (!await verified(file, asset, signal)) {
              await file.truncate(0)
              throw Error()
            }
          }
          await file.sync()
        } finally { await file.close() }
        signal.throwIfAborted()
        destination(root, asset)
        const staged = regular(partial)
        if (staged?.ino !== identity.ino || staged.dev !== identity.dev || staged.size !== asset.size ||
            regular(path)?.ino !== final?.ino) throw Error()
        renameSync(partial, path)
      }
      signal.throwIfAborted()
      complete += asset.size
      progress(complete)
    }
  } catch {
    throw Error(signal.aborted ? 'download_cancelled' : 'download_failed')
  }
}
