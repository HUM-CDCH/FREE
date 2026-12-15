/**
 * The canonical package format and its whole-package validation, which `artifact-store.ts` runs on this module's
 * worker thread so hashing, unpacking and JSON parsing a package never stall Studio's event loop.
 *
 * Node loads this file as a worker's entry (resolved as `db/canonical-package-worker`): with its own type stripping in
 * the built server, the development server and Vitest, and with tsx's loader under tsx. It therefore imports only
 * `node:` builtins and `fflate`, and uses only erasable TypeScript syntax.
 */
import { createHash } from 'node:crypto'
import { lstat, open, readFile, type FileHandle } from 'node:fs/promises'
import { isMainThread, parentPort, workerData } from 'node:worker_threads'
import { inflateRawSync } from 'node:zlib'
import { strFromU8, unzipSync } from 'fflate'

/** Hard cap on uncompressed metadata JSON (`manifest.json` / `parsed_document.json`) to prevent zip-bomb inflation. */
export const MAX_METADATA_UNCOMPRESSED_BYTES = 8 * 1024 * 1024

export type CanonicalPackageMetadata = {
  pageCount: number | null
  markdownBytes: number | null
}

export const PACKAGE_VERSION = 'canonical-ingestion-package.v1'
export const DOCUMENT_VERSION = 'parsed_document.v2'
export const ENTRIES = {
  pdf: { path: 'source.pdf', mediaType: 'application/pdf' },
  source: { path: 'parsed_document.json', mediaType: 'application/json' },
  markdown: {
    path: 'artifacts/document.llm.md',
    mediaType: 'text/markdown; charset=utf-8',
  },
} as const
const PACKAGE_NAMES = [
  'manifest.json',
  ...Object.values(ENTRIES).map(({ path }) => path),
].sort()

export type CanonicalArtifact = keyof typeof ENTRIES
type ManifestEntry = {
  path: string
  media_type: string
  size: number
  sha256: string
}
export type Manifest = {
  package_version: string
  parsed_document_schema_version: string
  source_sha256: string
  preprocess_id: string
  entries: ManifestEntry[]
}

export function sha256(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

function jsonObject(bytes: Uint8Array, label: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(strFromU8(bytes))
    if (value && typeof value === 'object' && !Array.isArray(value))
      return value as Record<string, unknown>
  } catch {
    // The bounded error below is the public storage contract.
  }
  throw new Error(`${label} is not a JSON object.`)
}

function manifestFrom(bytes: Uint8Array): Manifest {
  const value = jsonObject(bytes, 'Canonical package manifest')
  if (
    value.package_version !== PACKAGE_VERSION ||
    value.parsed_document_schema_version !== DOCUMENT_VERSION ||
    typeof value.source_sha256 !== 'string' ||
    typeof value.preprocess_id !== 'string' ||
    !Array.isArray(value.entries)
  )
    throw new Error('Canonical package manifest is invalid.')
  return value as Manifest
}

export function validateEntries(
  archive: Record<string, Uint8Array>,
): { manifest: Manifest; document: Record<string, unknown> } {
  const names = Object.keys(archive).sort()
  if (
    names.length !== PACKAGE_NAMES.length ||
    names.some((name, index) => name !== PACKAGE_NAMES[index])
  )
    throw new Error('Canonical package entries do not match the fixed layout.')

  const manifest = manifestFrom(archive['manifest.json'])
  const expected = Object.values(ENTRIES)
  if (manifest.entries.length !== expected.length)
    throw new Error('Canonical package manifest entries are incomplete.')

  for (const [index, { path, mediaType }] of expected.entries()) {
    const bytes = archive[path]
    const record = manifest.entries[index]
    if (
      !bytes ||
      record?.path !== path ||
      record.media_type !== mediaType ||
      record.size !== bytes.byteLength ||
      record.sha256 !== sha256(bytes)
    )
      throw new Error('Canonical package entry integrity check failed.')
  }

  const pdf = archive[ENTRIES.pdf.path]
  if (strFromU8(pdf.subarray(0, 5)) !== '%PDF-')
    throw new Error('Canonical package Source Document is not a PDF.')
  const document = jsonObject(
    archive[ENTRIES.source.path],
    'Canonical parsed document',
  )
  const identity = document.document
  const preprocessing = document.preprocessing
  const sourceSha256 = sha256(pdf)
  if (
    document.schema_version !== DOCUMENT_VERSION ||
    !identity ||
    typeof identity !== 'object' ||
    (identity as Record<string, unknown>).content_sha256 !== sourceSha256 ||
    manifest.source_sha256 !== sourceSha256 ||
    !preprocessing ||
    typeof preprocessing !== 'object' ||
    (preprocessing as Record<string, unknown>).preprocess_id !==
      manifest.preprocess_id
  )
    throw new Error('Canonical package identity is inconsistent.')
  return { manifest, document }
}

/** What the store asks this worker: validate the whole file at `path`, then return one entry (or nothing). */
export type PackageReadRequest = {
  path: string
  artifactSha256: string
  artifact: CanonicalArtifact | null
}

/** Validates the whole package at `path`, a regular file whose bytes hash to `artifactSha256`, and returns one entry. */
async function readValidated({ path, artifactSha256, artifact }: PackageReadRequest): Promise<Uint8Array | null> {
  const info = await lstat(path)
  if (!info.isFile() || info.isSymbolicLink())
    throw new Error('Canonical package is unavailable.')
  const packageBytes = await readFile(path)
  if (sha256(packageBytes) !== artifactSha256)
    throw new Error('Canonical package integrity check failed.')
  const archive = unzipSync(packageBytes)
  validateEntries(archive)
  return artifact === null ? null : archive[ENTRIES[artifact].path]
}

/** Reads only `manifest.json` (`canonical.md` byte size) and `parsed_document.json` (`page_count`) from the ZIP
 *  central directory without loading `canonical.md` or `source.pdf` bytes into memory. */
export async function readPackageMetadata(path: string): Promise<CanonicalPackageMetadata> {
  const info = await lstat(path)
  if (!info.isFile() || info.isSymbolicLink())
    throw new Error('Canonical package is unavailable.')
  const fileSize = info.size
  if (fileSize < 22) throw new Error('Canonical package is truncated.')
  const handle: FileHandle = await open(path, 'r')
  try {
    const tailLen = Math.min(fileSize, 22 + 65_535)
    const tail = Buffer.allocUnsafe(tailLen)
    await handle.read(tail, 0, tailLen, fileSize - tailLen)
    let eocd = -1
    for (let i = tailLen - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tailLen) {
        eocd = i
        break
      }
    }
    if (eocd < 0) throw new Error('Canonical package end-of-central-directory not found.')
    const entryCount = tail.readUInt16LE(eocd + 10)
    const cdSize = tail.readUInt32LE(eocd + 12)
    const cdOffset = tail.readUInt32LE(eocd + 16)
    if (cdOffset + cdSize > fileSize || cdSize > 16 * 1024 * 1024)
      throw new Error('Canonical package central directory bounds are invalid.')
    const cd = Buffer.allocUnsafe(cdSize)
    await handle.read(cd, 0, cdSize, cdOffset)

    const targets = new Map<
      string,
      { method: number; compressedSize: number; uncompressedSize: number; localHeaderOffset: number }
    >()
    let pos = 0
    for (let i = 0; i < entryCount && pos + 46 <= cdSize; i += 1) {
      if (cd.readUInt32LE(pos) !== 0x02014b50) throw new Error('Invalid ZIP central directory entry.')
      const method = cd.readUInt16LE(pos + 10)
      const compressedSize = cd.readUInt32LE(pos + 20)
      const uncompressedSize = cd.readUInt32LE(pos + 24)
      const nameLen = cd.readUInt16LE(pos + 28)
      const extraLen = cd.readUInt16LE(pos + 30)
      const commentLen = cd.readUInt16LE(pos + 32)
      const localHeaderOffset = cd.readUInt32LE(pos + 42)
      const name = cd.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
      if (name === 'manifest.json' || name === ENTRIES.source.path)
        targets.set(name, { method, compressedSize, uncompressedSize, localHeaderOffset })
      pos += 46 + nameLen + extraLen + commentLen
    }

    const readEntryJson = async (name: string): Promise<Record<string, unknown> | null> => {
      const entry = targets.get(name)
      if (!entry) return null
      if (
        entry.compressedSize > MAX_METADATA_UNCOMPRESSED_BYTES ||
        entry.uncompressedSize > MAX_METADATA_UNCOMPRESSED_BYTES ||
        entry.localHeaderOffset + 30 > fileSize
      )
        throw new Error(`Canonical package entry ${name} exceeds metadata bounds.`)
      const lh = Buffer.allocUnsafe(30)
      await handle.read(lh, 0, 30, entry.localHeaderOffset)
      if (lh.readUInt32LE(0) !== 0x04034b50) throw new Error(`Invalid ZIP local header for ${name}.`)
      const localUncompressedSize = lh.readUInt32LE(22)
      if (localUncompressedSize > MAX_METADATA_UNCOMPRESSED_BYTES)
        throw new Error(`Canonical package entry ${name} exceeds metadata bounds.`)
      const dataOffset = entry.localHeaderOffset + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28)
      if (dataOffset + entry.compressedSize > fileSize)
        throw new Error(`Canonical package entry ${name} exceeds file size.`)
      const raw = Buffer.allocUnsafe(entry.compressedSize)
      await handle.read(raw, 0, entry.compressedSize, dataOffset)
      const bytes =
        entry.method === 0
          ? raw
          : entry.method === 8
            ? inflateRawSync(raw, { maxOutputLength: MAX_METADATA_UNCOMPRESSED_BYTES })
            : null
      if (!bytes) throw new Error(`Unsupported ZIP compression method ${entry.method} for ${name}.`)
      const parsed: unknown = JSON.parse(strFromU8(bytes))
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null
    }

    const manifest = await readEntryJson('manifest.json')
    const source = await readEntryJson(ENTRIES.source.path)
    const entries = Array.isArray(manifest?.entries) ? (manifest.entries as Array<Record<string, unknown>>) : []
    const markdownEntry = entries.find((entry) => entry?.path === ENTRIES.markdown.path)
    const markdownBytes =
      typeof markdownEntry?.size === 'number' && Number.isFinite(markdownEntry.size) && markdownEntry.size >= 0
        ? markdownEntry.size
        : null
    const topPageCount = source?.page_count
    const nestedPageCount =
      source?.document && typeof source.document === 'object' && !Array.isArray(source.document)
        ? (source.document as Record<string, unknown>).page_count
        : undefined
    const pageCount =
      typeof topPageCount === 'number' && Number.isInteger(topPageCount) && topPageCount > 0
        ? topPageCount
        : typeof nestedPageCount === 'number' && Number.isInteger(nestedPageCount) && nestedPageCount > 0
          ? nestedPageCount
          : null
    return { pageCount, markdownBytes }
  } finally {
    await handle.close()
  }
}

export const READER_ROLE = 'canonical-package-reader'

// The worker's whole program: one request at a time (the store's lane sends the next only after this reply), and only
// the selected entry goes back, moved rather than copied. The rest of the package is garbage once this returns.
if (!isMainThread && (workerData as { role?: unknown } | null)?.role === READER_ROLE && parentPort) {
  const port = parentPort
  port.on('message', (request: PackageReadRequest) => {
    readValidated(request).then(
      (selected) => {
        if (selected === null) return port.postMessage({ value: null })
        const bytes = selected.byteOffset === 0 && selected.byteLength === selected.buffer.byteLength
          ? selected
          : selected.slice()
        port.postMessage({ value: bytes }, [bytes.buffer as ArrayBuffer])
      },
      (error: unknown) => port.postMessage({
        error: {
          message: error instanceof Error ? error.message : String(error),
          code: (error as NodeJS.ErrnoException | null)?.code,
        },
      }),
    )
  })
}
