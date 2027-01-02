import { createHash } from 'node:crypto'
import { constants, lstatSync, mkdirSync, renameSync } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { dirname, isAbsolute, join, normalize, parse, sep } from 'node:path'
import { rapidocrUrl } from './rapidocr.ts'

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
export async function verifiedAsset(file: FileHandle, asset: Asset, signal: AbortSignal) {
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
  const headers = new Headers({ 'Accept-Encoding': 'identity' })
  if (offset) headers.set('Range', 'bytes=' + offset + '-')
  const pinned = rapidocrUrl(asset)
  if (pinned) return send(pinned, { signal, redirect: 'error', credentials: 'omit', headers })
  let url = new URL('https://huggingface.co/' + asset.repo + '/resolve/' + asset.revision + '/' + asset.name)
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
        ready = await verifiedAsset(existing, asset, signal)
      }
      if (!ready) {
        const previous = regular(partial)
        const flags = constants.O_RDWR | noFollow | (previous ? 0 : constants.O_CREAT | constants.O_EXCL)
        const file = await open(partial, flags, 0o600)
        let identity
        try {
          identity = await file.stat()
          if (!await verifiedAsset(file, asset, signal)) {
            const offset = identity.size < asset.size ? identity.size : 0
            const response = await request(asset, offset, signal, send)
            await receive(file, asset, offset, response, signal, n => progress(complete + n))
            if (!await verifiedAsset(file, asset, signal)) {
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

export type VerifiedFileDownloadError =
  | 'cancelled'
  | 'codex_source_rejected'
  | 'codex_download_timeout'
  | 'codex_integrity_failed'
  | 'codex_disk_full'
  | 'codex_download_failed'

export type VerifiedFileDownloadOptions = {
  url: string
  isAllowedUrl: (url: string, isInitialHop: boolean) => boolean
  destinationPath: string
  partialPath: string
  size: number
  sha256: string
  signal: AbortSignal
  progress: (bytes: number) => void
  send?: typeof fetch
  headerTimeoutMs?: number
  stallTimeoutMs?: number
  maxRedirects?: number
}

class TransferError extends Error {
  readonly code: VerifiedFileDownloadError
  constructor(code: VerifiedFileDownloadError) {
    super(code)
    this.code = code
  }
}

async function verifiedRaw(file: FileHandle, size: number, sha256: string, signal: AbortSignal): Promise<boolean> {
  const stat = await file.stat()
  if (!stat.isFile() || stat.nlink !== 1) throw new TransferError('codex_integrity_failed')
  if (stat.size !== size) return false
  const hash = createHash('sha256')
  const chunk = Buffer.allocUnsafe(Math.min(size, 1024 * 1024))
  for (let at = 0; at < size;) {
    if (signal.aborted) throw new TransferError('cancelled')
    const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, size - at), at)
    if (!bytesRead) throw new TransferError('codex_integrity_failed')
    hash.update(chunk.subarray(0, bytesRead))
    at += bytesRead
  }
  return hash.digest('hex') === sha256
}

async function fetchWithPolicy(
  initialUrl: string,
  isAllowedUrl: (url: string, isInitialHop: boolean) => boolean,
  offset: number,
  signal: AbortSignal,
  send: typeof fetch,
  headerTimeoutMs: number,
  maxRedirects: number,
): Promise<Response> {
  let current = initialUrl
  const headers = new Headers({ 'Accept-Encoding': 'identity' })
  if (offset > 0) headers.set('Range', 'bytes=' + offset + '-')
  for (let hops = 0; hops <= maxRedirects; hops++) {
    if (signal.aborted) throw new TransferError('cancelled')
    if (!isAllowedUrl(current, hops === 0)) {
      throw new TransferError('codex_source_rejected')
    }
    // Use a dedicated AbortController cleared as soon as response headers arrive
    // so the header timeout never aborts an active streaming body transfer.
    const headerAbort = new AbortController()
    let headerTimedOut = false
    const onParentAbort = () => headerAbort.abort()
    signal.addEventListener('abort', onParentAbort, { once: true })
    const headerTimer = setTimeout(() => {
      headerTimedOut = true
      headerAbort.abort()
    }, headerTimeoutMs)
    let response: Response
    try {
      response = await send(current, { signal: headerAbort.signal, redirect: 'manual', credentials: 'omit', headers })
    } catch {
      if (signal.aborted) throw new TransferError('cancelled')
      if (headerTimedOut) throw new TransferError('codex_download_timeout')
      throw new TransferError('codex_download_failed')
    } finally {
      clearTimeout(headerTimer)
      signal.removeEventListener('abort', onParentAbort)
    }
    if (![301, 302, 303, 307, 308].includes(response.status)) return response
    await response.body?.cancel().catch(() => {})
    const location = response.headers.get('location')
    if (!location) throw new TransferError('codex_source_rejected')
    let next: URL
    try {
      next = new URL(location, current)
    } catch {
      throw new TransferError('codex_source_rejected')
    }
    current = next.href
  }
  throw new TransferError('codex_source_rejected')
}

async function receiveVerifiedStream(
  file: FileHandle,
  size: number,
  offset: number,
  response: Response,
  signal: AbortSignal,
  stallTimeoutMs: number,
  report: (n: number) => void,
): Promise<'ok' | 'retry_from_zero'> {
  const { headers, status } = response
  const reader = response.body?.getReader()
  let stalled = false
  let stallTimer: ReturnType<typeof setTimeout> | undefined
  const cancel = () => {
    if (stallTimer) clearTimeout(stallTimer)
    void reader?.cancel().catch(() => {})
  }
  const resetStall = () => {
    if (stallTimer) clearTimeout(stallTimer)
    stallTimer = setTimeout(() => {
      stalled = true
      void reader?.cancel().catch(() => {})
    }, stallTimeoutMs)
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    if (signal.aborted) throw new TransferError('cancelled')
    if ((await file.stat()).nlink !== 1) throw new TransferError('codex_integrity_failed')
    if (status === 416 && offset > 0) {
      await file.truncate(0)
      report(0)
      return 'retry_from_zero'
    }
    const range = headers.get('content-range')
    const length = headers.get('content-length')
    if (
      !reader ||
      response.redirected ||
      (headers.get('content-encoding') ?? 'identity').toLowerCase() !== 'identity'
    ) {
      throw new TransferError('codex_download_failed')
    }
    if (status === 200 && range === null) {
      offset = 0
    } else if (status !== 206 || !offset || range !== 'bytes ' + offset + '-' + (size - 1) + '/' + size) {
      throw new TransferError('codex_download_failed')
    }
    if (length !== null && (!/^\d+$/.test(length) || Number(length) !== size - offset)) {
      throw new TransferError('codex_integrity_failed')
    }
    if (offset === 0) await file.truncate(0)
    resetStall()
    for (;;) {
      const { value, done } = await reader.read()
      if (signal.aborted) throw new TransferError('cancelled')
      if (stalled) throw new TransferError('codex_download_timeout')
      if (done) break
      resetStall()
      if (value.byteLength > size - offset) throw new TransferError('codex_integrity_failed')
      for (let at = 0; at < value.length;) {
        const { bytesWritten } = await file.write(value, at, value.length - at, offset)
        if (!bytesWritten) throw new TransferError('codex_download_failed')
        at += bytesWritten
        offset += bytesWritten
      }
      if (offset < size) report(offset)
    }
    if (offset !== size) throw new TransferError('codex_download_failed')
    return 'ok'
  } catch (error) {
    if (signal.aborted) throw new TransferError('cancelled')
    if (stalled) throw new TransferError('codex_download_timeout')
    if (error instanceof TransferError) throw error
    if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOSPC') {
      throw new TransferError('codex_disk_full')
    }
    throw new TransferError('codex_download_failed')
  } finally {
    if (stallTimer) clearTimeout(stallTimer)
    signal.removeEventListener('abort', cancel)
    cancel()
  }
}

function assertSafeTargetAncestors(targetPath: string): void {
  const dir = dirname(targetPath)
  const stat = lstatSync(dir, { throwIfNoEntry: false })
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new TransferError('codex_download_failed')
  }
}

export async function downloadVerifiedFile(options: VerifiedFileDownloadOptions): Promise<void> {
  const {
    url,
    isAllowedUrl,
    destinationPath,
    partialPath,
    size,
    sha256,
    signal,
    progress,
    send = fetch,
    headerTimeoutMs = 30_000,
    stallTimeoutMs = 60_000,
    maxRedirects = 5,
  } = options

  if (signal.aborted) throw Error('cancelled')
  if (!isAbsolute(destinationPath) || !isAbsolute(partialPath) || !Number.isSafeInteger(size) || size <= 0 || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw Error('codex_download_failed')
  }

  const noFollow = constants.O_NOFOLLOW ?? 0
  try {
    assertSafeTargetAncestors(destinationPath)
    assertSafeTargetAncestors(partialPath)

    const finalStat = regular(destinationPath)
    if (finalStat?.size === size) {
      await using existing = await open(destinationPath, constants.O_RDONLY | noFollow)
      if (await verifiedRaw(existing, size, sha256, signal)) {
        progress(size)
        return
      }
    }

    const previous = regular(partialPath)
    const flags = constants.O_RDWR | noFollow | (previous ? 0 : constants.O_CREAT | constants.O_EXCL)
    const file = await open(partialPath, flags, 0o600)
    let identity
    try {
      identity = await file.stat()
      if (!(await verifiedRaw(file, size, sha256, signal))) {
        let offset = identity.size < size ? identity.size : 0
        if (offset > 0) progress(offset)
        for (let attempt = 0; attempt < 2; attempt++) {
          const response = await fetchWithPolicy(
            url,
            isAllowedUrl,
            offset,
            signal,
            send,
            headerTimeoutMs,
            maxRedirects,
          )
          const outcome = await receiveVerifiedStream(file, size, offset, response, signal, stallTimeoutMs, progress)
          if (outcome === 'ok') break
          offset = 0
        }
        if (!(await verifiedRaw(file, size, sha256, signal))) {
          await file.truncate(0)
          throw new TransferError('codex_integrity_failed')
        }
      }
      await file.sync()
    } finally {
      await file.close().catch(() => {})
    }

    if (signal.aborted) throw new TransferError('cancelled')
    assertSafeTargetAncestors(destinationPath)
    const staged = regular(partialPath)
    if (
      staged?.ino !== identity.ino ||
      staged.dev !== identity.dev ||
      staged.size !== size ||
      regular(destinationPath)?.ino !== finalStat?.ino
    ) {
      throw new TransferError('codex_integrity_failed')
    }
    renameSync(partialPath, destinationPath)
    progress(size)
  } catch (error) {
    if (signal.aborted) throw Error('cancelled')
    if (error instanceof TransferError) throw Error(error.code)
    if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOSPC') {
      throw Error('codex_disk_full')
    }
    throw Error('codex_download_failed')
  }
}
