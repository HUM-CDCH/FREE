import { createHash, type Hash } from 'node:crypto'
import { constants as fsConstants, lstatSync, mkdirSync, readdirSync } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { createGunzip } from 'node:zlib'

const RESERVED_WIN_NAME = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i
const UNSAFE_CHARS = /[:\\\x00-\x1f\x7f]/
const DEFAULT_MAX_ENTRIES = 256
const DEFAULT_MAX_DEPTH = 12
const DEFAULT_MAX_PAX_BYTES = 64 * 1024
const DEFAULT_MAX_DECOMPRESSED_BYTES = 1024 * 1024 * 1024 // 1 GiB hard cap
const MAX_MANIFEST_BYTES = 1024 * 1024 // 1 MiB
const NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0

export type CodexCatalogFileSpec = {
  readonly path: string
  readonly size: number
  readonly sha256: string
  readonly executable: boolean
}

export type CodexArchiveCatalog = {
  readonly archive: {
    readonly size: number
    readonly sha256: string
    readonly expandedSize: number
  }
  readonly manifest?: {
    readonly pathDir: string
    readonly resourcesDir?: string
  }
  readonly files: readonly CodexCatalogFileSpec[]
}

export type InspectedTarEntry =
  | {
      type: 'dir'
      path: string
      mode: number
    }
  | {
      type: 'file'
      path: string
      size: number
      sha256: string
      executable: boolean
      mode: number
      text?: string
    }

export type InspectTarGzResult = {
  archiveSize: number
  archiveSha256: string
  expandedSize: number
  entries: InspectedTarEntry[]
}

export type ExtractTarGzOptions = {
  catalog: CodexArchiveCatalog
  maxBytes?: number
  maxEntries?: number
  signal?: AbortSignal
  onProgress?: (extractedBytes: number, totalBytes: number) => void
}

export type ExtractedFileSummary = {
  path: string
  size: number
  sha256: string
  executable: boolean
}

export type ExtractTarGzResult = {
  archiveSize: number
  archiveSha256: string
  expandedSize: number
  files: ExtractedFileSummary[]
}

export function validateSegment(segment: string): void {
  if (!segment || segment === '.' || segment === '..') {
    throw Error(`Unsafe archive path segment: ${JSON.stringify(segment)}`)
  }
  if (UNSAFE_CHARS.test(segment) || /[ .]$/.test(segment) || RESERVED_WIN_NAME.test(segment)) {
    throw Error(`Invalid or reserved filename segment: ${JSON.stringify(segment)}`)
  }
}

export function validateRelPath(
  rawPath: string,
  { allowTrailingSlash = false, maxDepth = DEFAULT_MAX_DEPTH }: { allowTrailingSlash?: boolean; maxDepth?: number } = {},
): string {
  if (typeof rawPath !== 'string' || !rawPath.length) {
    throw Error('Empty archive or manifest path')
  }
  if (rawPath.startsWith('/')) throw Error(`Absolute path rejected: ${rawPath}`)
  if (UNSAFE_CHARS.test(rawPath)) throw Error(`Unsafe character in path: ${rawPath}`)
  const trimmed = allowTrailingSlash && rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath
  if (!trimmed || trimmed.endsWith('/')) throw Error(`Invalid path structure: ${rawPath}`)
  const parts = trimmed.split('/')
  if (parts.length > maxDepth) throw Error(`Archive path depth exceeds limit (${maxDepth}): ${rawPath}`)
  for (const part of parts) validateSegment(part)
  return parts.join('/')
}

/**
 * Verifies that no path component from `stopAt` (exclusive, if provided and an
 * ancestor of `targetPath`) down to `targetPath` (inclusive) is a symlink or
 * junction. When `stopAt` is omitted, walks to filesystem root.
 */
export function assertNoSymlinkChain(targetPath: string, stopAt?: string): void {
  const resolvedTarget = resolve(targetPath)
  const resolvedStop = stopAt ? resolve(stopAt) : undefined
  for (let dir = resolvedTarget; ; dir = dirname(dir)) {
    const info = lstatSync(dir, { throwIfNoEntry: false })
    if (info?.isSymbolicLink()) {
      throw Error(`Refusing symbolic link or junction in path: ${dir}`)
    }
    if (resolvedStop && dir === resolvedStop) break
    const parent = dirname(dir)
    if (parent === dir) break
  }
}

function parseOctal(buf: Uint8Array, start: number, end: number, label: string): number {
  const raw = Buffer.from(buf.buffer, buf.byteOffset + start, end - start)
    .toString('utf8')
    .replace(/\0.*$/, '')
    .trim()
  if (!raw) return 0
  if (!/^[0-7]+$/.test(raw)) throw Error(`Invalid tar octal ${label}: ${raw}`)
  return parseInt(raw, 8)
}

export function parsePaxRecords(data: Uint8Array): Record<string, string> {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  const record: Record<string, string> = Object.create(null)
  let bytePos = 0
  while (bytePos < buf.length) {
    const space = buf.indexOf(0x20, bytePos)
    if (space <= bytePos) throw Error('Malformed PAX header length')
    const lenText = buf.subarray(bytePos, space).toString('ascii')
    if (!/^[1-9][0-9]*$/.test(lenText)) throw Error('Invalid PAX record length')
    const byteLen = Number(lenText)
    if (!Number.isSafeInteger(byteLen) || byteLen < 4 || bytePos + byteLen > buf.length) {
      throw Error('Truncated or invalid PAX record length')
    }
    const slice = buf.subarray(bytePos, bytePos + byteLen)
    if (slice[slice.length - 1] !== 0x0a) {
      throw Error('Malformed PAX record terminator')
    }
    const line = slice.subarray(0, slice.length - 1).toString('utf8')
    const firstSpace = line.indexOf(' ')
    const eq = line.indexOf('=', firstSpace + 1)
    if (eq <= firstSpace + 1) throw Error('Malformed PAX key=value record')
    const key = line.slice(firstSpace + 1, eq)
    const value = line.slice(eq + 1)
    if (key === 'linkpath') throw Error('Tar links are not permitted in PAX headers')
    record[key] = value
    bytePos += byteLen
  }
  return record
}

class ChunkQueue {
  #chunks: Buffer[] = []
  #offset = 0
  #length = 0

  get length(): number {
    return this.#length
  }

  push(chunk: Buffer): void {
    if (!chunk.length) return
    this.#chunks.push(chunk)
    this.#length += chunk.length
  }

  readExact(n: number): Buffer | null {
    if (this.#length < n) return null
    if (n === 0) return Buffer.alloc(0)
    const head = this.#chunks[0]
    if (head.length - this.#offset >= n) {
      const slice = head.subarray(this.#offset, this.#offset + n)
      this.#offset += n
      this.#length -= n
      if (this.#offset === head.length) {
        this.#chunks.shift()
        this.#offset = 0
      }
      return slice
    }
    const out = Buffer.allocUnsafe(n)
    let written = 0
    while (written < n) {
      const cur = this.#chunks[0]
      const avail = cur.length - this.#offset
      const take = Math.min(avail, n - written)
      cur.copy(out, written, this.#offset, this.#offset + take)
      written += take
      this.#offset += take
      this.#length -= take
      if (this.#offset === cur.length) {
        this.#chunks.shift()
        this.#offset = 0
      }
    }
    return out
  }

  takeUpTo(n: number): Buffer {
    if (n <= 0 || this.#length === 0) return Buffer.alloc(0)
    const head = this.#chunks[0]
    const avail = head.length - this.#offset
    const take = Math.min(avail, n)
    const slice = head.subarray(this.#offset, this.#offset + take)
    this.#offset += take
    this.#length -= take
    if (this.#offset === head.length) {
      this.#chunks.shift()
      this.#offset = 0
    }
    return slice
  }
}

type ActiveFileSink = {
  path: string
  size: number
  executable: boolean
  mode: number
  hash: Hash
  handle?: FileHandle
  capture?: Buffer[]
}

type TarStreamHandlers = {
  maxBytes: number
  maxEntries: number
  allowedFiles?: ReadonlyMap<string, CodexCatalogFileSpec>
  capturePaths?: ReadonlySet<string>
  destDir?: string
  dirMode: number
  fileExecMode: number
  fileDataMode: number
  signal?: AbortSignal
  onProgress?: (extractedBytes: number, totalBytes: number) => void
  totalExpectedBytes?: number
}

function isAllZero(buf: Uint8Array): boolean {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== 0) return false
  }
  return true
}

function parseTarHeaderBlock(hdr: Buffer, pax: Record<string, string> | null) {
  const storedChecksum = parseOctal(hdr, 148, 156, 'checksum')
  let computedChecksum = 0
  for (let i = 0; i < 512; i++) {
    computedChecksum += i >= 148 && i < 156 ? 0x20 : hdr[i]
  }
  if (storedChecksum !== computedChecksum) {
    throw Error('Invalid tar header checksum')
  }

  const name = hdr.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
  const prefix = hdr.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
  const rawMode = parseOctal(hdr, 100, 108, 'mode')
  const rawSize = parseOctal(hdr, 124, 136, 'size')
  const typeByte = hdr[156]
  const typeflag = typeByte === 0 ? '0' : String.fromCharCode(typeByte)

  if (pax?.size != null && !/^(?:0|[1-9][0-9]*)$/.test(pax.size)) {
    throw Error(`Invalid PAX entry size: ${pax.size}`)
  }
  const size = pax?.size != null ? Number(pax.size) : rawSize
  if (!Number.isSafeInteger(size) || size < 0) {
    throw Error('Invalid tar entry size')
  }

  return { name, prefix, rawMode, size, typeflag }
}

async function openRegularSourceStream(
  source: string | Uint8Array | Readable,
  expectedSize?: number,
  signal?: AbortSignal,
): Promise<{ stream: Readable; closeHandle?: () => Promise<void> }> {
  if (signal?.aborted) throw Error('cancelled')
  if (typeof source === 'string') {
    const infoLink = lstatSync(source, { throwIfNoEntry: false })
    if (infoLink?.isSymbolicLink()) {
      throw Error(`Refusing symbolic link archive source: ${source}`)
    }
    const handle = await open(source, fsConstants.O_RDONLY | NOFOLLOW)
    try {
      if (signal?.aborted) throw Error('cancelled')
      const info = await handle.stat()
      if (!info.isFile() || info.nlink !== 1) {
        throw Error(`Invalid archive source file: ${source}`)
      }
      if (expectedSize !== undefined && info.size !== expectedSize) {
        throw Error(`Codex archive size mismatch: expected ${expectedSize}, got ${info.size}`)
      }
    } catch (error) {
      await handle.close().catch(() => {})
      throw error
    }
    const stream = handle.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024 })
    return {
      stream,
      closeHandle: () => handle.close().catch(() => {}),
    }
  }
  if (source instanceof Uint8Array) {
    if (expectedSize !== undefined && source.byteLength !== expectedSize) {
      throw Error(`Codex archive size mismatch: expected ${expectedSize}, got ${source.byteLength}`)
    }
    return { stream: Readable.from([Buffer.from(source.buffer, source.byteOffset, source.byteLength)]) }
  }
  return { stream: source }
}

async function runTarGzPipeline(
  source: string | Uint8Array | Readable,
  handlers: TarStreamHandlers,
  expectedArchiveSha256?: string,
  expectedArchiveSize?: number,
): Promise<InspectTarGzResult> {
  if (handlers.signal?.aborted) throw Error('cancelled')

  const { stream: input, closeHandle } = await openRegularSourceStream(source, expectedArchiveSize, handlers.signal)
  const gunzip = createGunzip({ maxOutputLength: handlers.maxBytes })
  const archiveHash = createHash('sha256')
  let archiveSize = 0
  let decompressedBytes = 0
  let expandedSize = 0
  let inputEnded = false

  const entries: InspectedTarEntry[] = []
  const seen = new Set<string>()
  const dirs = new Set<string>()
  const files = new Set<string>()
  const queue = new ChunkQueue()

  const state: {
    phase: 'header' | 'pax' | 'file' | 'pad' | 'eof'
    pax: Record<string, string> | null
    remaining: number
    paddingAfterData: number
    paxChunks: Buffer[]
    activeFile: ActiveFileSink | null
    entryCount: number
  } = {
    phase: 'header',
    pax: null,
    remaining: 0,
    paddingAfterData: 0,
    paxChunks: [],
    activeFile: null,
    entryCount: 0,
  }

  const closeActiveFile = async () => {
    if (!state.activeFile?.handle) return
    const handle = state.activeFile.handle
    state.activeFile.handle = undefined
    await handle.close().catch(() => {})
  }

  const finishActiveFile = async () => {
    const file = state.activeFile
    if (!file) return

    const digest = file.hash.digest('hex')
    try {
      // Verify per-file SHA-256 BEFORE syncing or granting execute permission.
      if (handlers.allowedFiles) {
        const spec = handlers.allowedFiles.get(file.path)
        if (!spec || spec.sha256 !== digest) {
          throw Error(`Codex extracted file SHA-256 mismatch for ${file.path}`)
        }
      }
      if (file.handle) {
        if (process.platform !== 'win32') {
          await file.handle.chmod(file.mode)
        }
        await file.handle.sync()
      }
    } finally {
      if (file.handle) {
        const handle = file.handle
        file.handle = undefined
        await handle.close().catch(() => {})
      }
      state.activeFile = null
    }

    const text = file.capture ? Buffer.concat(file.capture).toString('utf8') : undefined
    entries.push({
      type: 'file',
      path: file.path,
      size: file.size,
      sha256: digest,
      executable: file.executable,
      mode: file.mode,
      ...(text !== undefined ? { text } : {}),
    })
  }

  const processQueue = async () => {
    while (true) {
      if (handlers.signal?.aborted) throw Error('cancelled')

      if (state.phase === 'eof') {
        const block = queue.readExact(512)
        if (!block) return
        if (!isAllZero(block)) {
          throw Error('Unexpected trailing non-zero data after tar end-of-archive marker')
        }
        continue
      }

      if (state.phase === 'pax') {
        if (state.remaining > 0) {
          const chunk = queue.takeUpTo(state.remaining)
          if (!chunk.length) return
          state.paxChunks.push(chunk)
          state.remaining -= chunk.length
        }
        if (state.remaining === 0) {
          state.pax = parsePaxRecords(Buffer.concat(state.paxChunks))
          state.paxChunks = []
          if (state.paddingAfterData > 0) {
            state.phase = 'pad'
            state.remaining = state.paddingAfterData
            state.paddingAfterData = 0
          } else {
            state.phase = 'header'
          }
          continue
        }
        return
      }

      if (state.phase === 'file') {
        if (state.remaining > 0) {
          const chunk = queue.takeUpTo(state.remaining)
          if (!chunk.length) return
          state.activeFile!.hash.update(chunk)
          if (state.activeFile!.capture) state.activeFile!.capture.push(Buffer.from(chunk))
          if (state.activeFile!.handle) {
            let offset = 0
            while (offset < chunk.length) {
              const { bytesWritten } = await state.activeFile!.handle.write(chunk, offset, chunk.length - offset)
              offset += bytesWritten
            }
          }
          state.remaining -= chunk.length
          expandedSize += chunk.length
          if (handlers.onProgress && handlers.totalExpectedBytes) {
            handlers.onProgress(expandedSize, handlers.totalExpectedBytes)
          }
        }
        if (state.remaining === 0) {
          await finishActiveFile()
          if (state.paddingAfterData > 0) {
            state.phase = 'pad'
            state.remaining = state.paddingAfterData
            state.paddingAfterData = 0
          } else {
            state.phase = 'header'
          }
          continue
        }
        return
      }

      if (state.phase === 'pad') {
        const skipped = queue.takeUpTo(state.remaining)
        if (!skipped.length) return
        state.remaining -= skipped.length
        if (state.remaining === 0) {
          state.phase = 'header'
          continue
        }
        return
      }

      // state.phase === 'header'
      const hdr = queue.readExact(512)
      if (!hdr) return
      if (isAllZero(hdr)) {
        if (state.pax) throw Error('Dangling PAX extended header at end of archive')
        state.phase = 'eof'
        continue
      }

      const { name, prefix, rawMode, size, typeflag } = parseTarHeaderBlock(hdr, state.pax)
      const pad = (512 - (size % 512)) % 512

      if (typeflag === 'x') {
        if (state.pax) throw Error('Unexpected nested PAX extended header')
        if (size > DEFAULT_MAX_PAX_BYTES) throw Error(`PAX extended header exceeds limit: ${size}`)
        state.paxChunks = []
        state.remaining = size
        state.paddingAfterData = pad
        state.phase = 'pax'
        continue
      }

      if (typeflag !== '0' && typeflag !== '5') {
        throw Error(`Unsupported or unsafe tar entry type: ${typeflag}`)
      }

      state.entryCount += 1
      if (state.entryCount > handlers.maxEntries) {
        throw Error(`Tar entry count exceeds limit (${handlers.maxEntries})`)
      }

      const rawPath = state.pax?.path ?? (prefix ? `${prefix}/${name}` : name)
      state.pax = null
      const relPath = validateRelPath(rawPath, { allowTrailingSlash: typeflag === '5' })
      const foldedKey = relPath.toLowerCase()

      if (seen.has(foldedKey)) throw Error(`Duplicate tar entry: ${relPath}`)
      seen.add(foldedKey)

      const parts = foldedKey.split('/')
      for (let i = 1; i < parts.length; i++) {
        const parent = parts.slice(0, i).join('/')
        if (files.has(parent)) throw Error(`Tar entry parent conflicts with file: ${parent}`)
        dirs.add(parent)
      }

      if (typeflag === '5') {
        if (size !== 0) throw Error(`Directory tar entry must have zero size: ${relPath}`)
        if (files.has(foldedKey)) throw Error(`Tar directory conflicts with file: ${relPath}`)
        dirs.add(foldedKey)
        entries.push({ type: 'dir', path: relPath, mode: handlers.dirMode })
        continue
      }

      if (dirs.has(foldedKey)) throw Error(`Tar file conflicts with directory: ${relPath}`)
      files.add(foldedKey)

      let executable = (rawMode & 0o111) !== 0
      if (handlers.allowedFiles) {
        const spec = handlers.allowedFiles.get(relPath)
        if (!spec) {
          throw Error(`Unexpected file not present in pinned Codex catalog: ${relPath}`)
        }
        if (spec.size !== size) {
          throw Error(`Codex file size mismatch for ${relPath}: expected ${spec.size}, got ${size}`)
        }
        executable = spec.executable
      }

      const mode = executable ? handlers.fileExecMode : handlers.fileDataMode
      let handle: FileHandle | undefined
      if (handlers.destDir) {
        const outPath = join(handlers.destDir, ...relPath.split('/'))
        mkdirSync(dirname(outPath), { recursive: true, mode: handlers.dirMode })
        assertNoSymlinkChain(dirname(outPath), handlers.destDir)
        // Create initially non-executable (0o600); grant execute bit only after SHA-256 verification.
        handle = await open(
          outPath,
          fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | NOFOLLOW,
          0o600,
        )
      }

      const capture =
        handlers.capturePaths?.has(relPath) && size <= MAX_MANIFEST_BYTES ? ([] as Buffer[]) : undefined

      state.activeFile = {
        path: relPath,
        size,
        executable,
        mode,
        hash: createHash('sha256'),
        handle,
        capture,
      }
      state.remaining = size
      state.paddingAfterData = pad
      state.phase = 'file'
    }
  }

  const onAbort = () => {
    const err = Error('cancelled')
    input.destroy(err)
    gunzip.destroy(err)
  }
  handlers.signal?.addEventListener('abort', onAbort, { once: true })

  try {
    if (handlers.signal?.aborted) {
      onAbort()
      throw Error('cancelled')
    }
    input.on('data', (chunk: Buffer) => {
      archiveSize += chunk.length
      if (expectedArchiveSize !== undefined && archiveSize > expectedArchiveSize) {
        const err = Error(`Codex archive size exceeds expected ${expectedArchiveSize} bytes`)
        input.destroy(err)
        gunzip.destroy(err)
        return
      }
      archiveHash.update(chunk)
    })
    input.once('end', () => {
      inputEnded = true
    })
    input.once('close', () => {
      if (!inputEnded && !gunzip.destroyed) {
        gunzip.destroy(Error(handlers.signal?.aborted ? 'cancelled' : 'Archive source closed prematurely'))
      }
    })
    input.on('error', (err) => {
      gunzip.destroy(err)
    })
    input.pipe(gunzip)

    for await (const rawChunk of gunzip) {
      if (handlers.signal?.aborted) throw Error('cancelled')
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
      decompressedBytes += chunk.length
      if (decompressedBytes > handlers.maxBytes) {
        throw Error(`Decompressed tar stream exceeds safety limit (${handlers.maxBytes} bytes)`)
      }
      queue.push(chunk)
      await processQueue()
    }

    if (state.phase === 'pax' || state.phase === 'file' || state.phase === 'pad') {
      throw Error('Truncated tar entry payload')
    }
    if (state.pax) throw Error('Dangling PAX extended header at end of archive')
    if (state.phase !== 'eof') {
      throw Error('Truncated tar archive: missing end-of-archive marker')
    }
    if (queue.length > 0) {
      const rem = queue.takeUpTo(queue.length)
      if (!isAllZero(rem)) throw Error('Unexpected trailing non-zero data after tar end-of-archive marker')
    }

    const archiveSha256 = archiveHash.digest('hex')
    if (expectedArchiveSize !== undefined && archiveSize !== expectedArchiveSize) {
      throw Error(`Codex archive size mismatch: expected ${expectedArchiveSize}, got ${archiveSize}`)
    }
    if (expectedArchiveSha256 && archiveSha256 !== expectedArchiveSha256) {
      throw Error(`Codex archive SHA-256 mismatch: expected ${expectedArchiveSha256}, got ${archiveSha256}`)
    }

    if (handlers.allowedFiles) {
      const extractedFiles = new Set(entries.filter((e) => e.type === 'file').map((e) => e.path))
      for (const expectedPath of handlers.allowedFiles.keys()) {
        if (!extractedFiles.has(expectedPath)) {
          throw Error(`Missing expected file in Codex archive: ${expectedPath}`)
        }
      }
    }

    return { archiveSize, archiveSha256, expandedSize, entries }
  } catch (error) {
    await closeActiveFile()
    if (handlers.signal?.aborted) throw Error('cancelled')
    throw error
  } finally {
    handlers.signal?.removeEventListener('abort', onAbort)
    input.destroy()
    gunzip.destroy()
    if (closeHandle) await closeHandle()
  }
}

export async function inspectTarGzStream(
  source: string | Uint8Array | Readable,
  options: {
    expectedArchiveSha256?: string
    expectedArchiveSize?: number
    maxBytes?: number
    maxEntries?: number
    capturePaths?: readonly string[]
    signal?: AbortSignal
  } = {},
): Promise<InspectTarGzResult> {
  return runTarGzPipeline(
    source,
    {
      maxBytes: options.maxBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES,
      maxEntries: options.maxEntries ?? DEFAULT_MAX_ENTRIES,
      capturePaths: options.capturePaths ? new Set(options.capturePaths) : undefined,
      dirMode: 0o755,
      fileExecMode: 0o755,
      fileDataMode: 0o644,
      signal: options.signal,
    },
    options.expectedArchiveSha256,
    options.expectedArchiveSize,
  )
}

export async function extractCodexTarGzStream(
  source: string | Uint8Array | Readable,
  destDir: string,
  options: ExtractTarGzOptions,
): Promise<ExtractTarGzResult> {
  if (options.signal?.aborted) throw Error('cancelled')

  const { catalog } = options
  const existing = lstatSync(destDir, { throwIfNoEntry: false })
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw Error(`Invalid Codex extraction destination: ${destDir}`)
    }
    if (readdirSync(destDir).length > 0) {
      throw Error(`Refusing to extract Codex into non-empty directory: ${destDir}`)
    }
  } else {
    mkdirSync(destDir, { recursive: true, mode: 0o700 })
  }
  const destStat = lstatSync(destDir, { throwIfNoEntry: false })
  if (!destStat || destStat.isSymbolicLink() || !destStat.isDirectory()) {
    throw Error(`Invalid Codex extraction destination: ${destDir}`)
  }

  const allowedFiles = new Map<string, CodexCatalogFileSpec>()
  for (const file of catalog.files) {
    allowedFiles.set(file.path, file)
  }
  const overhead = (catalog.files.length + 64) * 2048 + 64 * 1024
  const maxBytes = Math.min(options.maxBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES, catalog.archive.expandedSize + overhead)

  const result = await runTarGzPipeline(
    source,
    {
      maxBytes,
      maxEntries: options.maxEntries ?? DEFAULT_MAX_ENTRIES,
      allowedFiles,
      destDir,
      dirMode: 0o700,
      fileExecMode: 0o700,
      fileDataMode: 0o600,
      signal: options.signal,
      onProgress: options.onProgress,
      totalExpectedBytes: catalog.archive.expandedSize,
    },
    catalog.archive.sha256,
    catalog.archive.size,
  )

  // Materialize declared empty manifest directories (e.g. macOS empty codex-resources/).
  if (catalog.manifest) {
    for (const relDir of [catalog.manifest.pathDir, catalog.manifest.resourcesDir]) {
      if (!relDir) continue
      const safeDir = validateRelPath(relDir)
      const outDir = join(destDir, ...safeDir.split('/'))
      assertNoSymlinkChain(dirname(outDir), destDir)
      mkdirSync(outDir, { recursive: true, mode: 0o700 })
      assertNoSymlinkChain(outDir, destDir)
    }
  }

  return {
    archiveSize: result.archiveSize,
    archiveSha256: result.archiveSha256,
    expandedSize: result.expandedSize,
    files: result.entries
      .filter((entry): entry is Extract<InspectedTarEntry, { type: 'file' }> => entry.type === 'file')
      .map(({ path, size, sha256, executable }) => ({ path, size, sha256, executable })),
  }
}
