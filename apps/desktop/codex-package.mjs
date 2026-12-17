import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { gunzipSync } from 'node:zlib'

export const CODEX_RELEASE_TAG = 'rust-v0.178.0'
export const CODEX_VERSION = '0.178.0'
export const CODEX_LICENSE = 'Apache-2.0'
export const CODEX_VARIANT = 'codex-app-server'
export const RIPGREP_VERSION = '16.0.0'
export const RIPGREP_LICENSE = 'MIT OR Unlicense'

export const CODEX_TARGETS = Object.freeze({
  'win32:x64': Object.freeze({
    target: 'x86_64-pc-windows-msvc',
    sha256: '340f10be484b461023ebec5a315b27a4de4a770f109efe997c1e301939911b4a',
  }),
  'win32:arm64': Object.freeze({
    target: 'aarch64-pc-windows-msvc',
    sha256: 'c70ff0acf3ddfd51cda6aa0c7c9bc46f488041e8cf67f545be775b0e19354dcb',
  }),
  'darwin:arm64': Object.freeze({
    target: 'aarch64-apple-darwin',
    sha256: 'e29c972c91061059a441274febf42e372c4082f9a2e744de0dce2d31b3dcc675',
  }),
  'darwin:x64': Object.freeze({
    target: 'x86_64-apple-darwin',
    sha256: 'cbdca6ac3c1512861e9137cf02fc4406e97f5fd208ba5e926ca7664582dc776c',
  }),
  'linux:x64': Object.freeze({
    target: 'x86_64-unknown-linux-musl',
    sha256: '967f7be97e200ea48919747ffec0cc588083748bc1146d5d0fe388ce9a3dc586',
  }),
  'linux:arm64': Object.freeze({
    target: 'aarch64-unknown-linux-musl',
    sha256: 'd64bf2af48f002647043cd2bf416d5ddb2c70f48eb9a6471585bea2cd58601d9',
  }),
})

const RESERVED_WIN_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const UNSAFE_CHARS = /[:\\\x00-\x1f\x7f]/
const stat = (path) => lstatSync(path, { throwIfNoEntry: false })

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

export function resolveCodexTarget(platform = process.platform, arch = process.arch) {
  const entry = CODEX_TARGETS[`${platform}:${arch}`]
  if (!entry) throw Error(`Unsupported Codex runtime target: ${platform}:${arch}`)
  const archiveName = `codex-app-server-package-${entry.target}.tar.gz`
  return {
    target: entry.target,
    sha256: entry.sha256,
    version: CODEX_VERSION,
    tag: CODEX_RELEASE_TAG,
    license: CODEX_LICENSE,
    variant: CODEX_VARIANT,
    archiveName,
    url: `https://github.com/openai/codex/releases/download/${CODEX_RELEASE_TAG}/${archiveName}`,
  }
}

function resolveTargetDescriptor(target) {
  if (!target) return resolveCodexTarget()
  if (typeof target === 'string') {
    for (const entry of Object.values(CODEX_TARGETS)) {
      if (entry.target === target) {
        const archiveName = `codex-app-server-package-${entry.target}.tar.gz`
        return {
          target: entry.target,
          sha256: entry.sha256,
          version: CODEX_VERSION,
          tag: CODEX_RELEASE_TAG,
          license: CODEX_LICENSE,
          variant: CODEX_VARIANT,
          archiveName,
          url: `https://github.com/openai/codex/releases/download/${CODEX_RELEASE_TAG}/${archiveName}`,
        }
      }
    }
    throw Error(`Unknown Codex runtime target: ${target}`)
  }
  if (typeof target === 'object' && typeof target.target === 'string') {
    return resolveTargetDescriptor(target.target)
  }
  throw Error('Invalid Codex target descriptor')
}

export function assertNoSymlinkChain(targetPath) {
  const resolved = resolve(targetPath)
  for (let dir = resolved; dir !== dirname(dir); dir = dirname(dir)) {
    const info = stat(dir)
    if (info?.isSymbolicLink()) throw Error(`Refusing symbolic link or junction in path: ${dir}`)
  }
}

function validateSegment(segment) {
  if (!segment || segment === '.' || segment === '..') {
    throw Error(`Unsafe archive path segment: ${JSON.stringify(segment)}`)
  }
  if (UNSAFE_CHARS.test(segment) || /[ .]$/.test(segment) || RESERVED_WIN_NAME.test(segment)) {
    throw Error(`Invalid or reserved filename segment: ${JSON.stringify(segment)}`)
  }
}

export function validateRelPath(rawPath, { allowTrailingSlash = false } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.length) {
    throw Error('Empty archive or manifest path')
  }
  if (rawPath.startsWith('/')) throw Error(`Absolute path rejected: ${rawPath}`)
  if (UNSAFE_CHARS.test(rawPath)) throw Error(`Unsafe character in path: ${rawPath}`)
  const trimmed = allowTrailingSlash && rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath
  if (!trimmed || trimmed.endsWith('/')) throw Error(`Invalid path structure: ${rawPath}`)
  const parts = trimmed.split('/')
  for (const part of parts) validateSegment(part)
  return parts.join('/')
}

function parseOctal(buf, start, end, label) {
  const raw = buf.subarray(start, end).toString('utf8').replace(/\0.*$/, '').trim()
  if (!raw) return 0
  if (!/^[0-7]+$/.test(raw)) throw Error(`Invalid tar octal ${label}: ${raw}`)
  return parseInt(raw, 8)
}

function parsePaxRecords(data) {
  const record = {}
  let bytePos = 0
  while (bytePos < data.length) {
    const space = data.indexOf(0x20, bytePos)
    if (space <= bytePos) throw Error('Malformed PAX header length')
    const lenText = data.subarray(bytePos, space).toString('ascii')
    if (!/^[1-9][0-9]*$/.test(lenText)) throw Error('Invalid PAX record length')
    const byteLen = Number(lenText)
    if (!Number.isSafeInteger(byteLen) || byteLen < 4 || bytePos + byteLen > data.length) {
      throw Error('Truncated or invalid PAX record length')
    }
    const slice = data.subarray(bytePos, bytePos + byteLen)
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

export function parseTarGz(gzBuffer) {
  const tar = gunzipSync(gzBuffer)
  const entries = []
  const seen = new Set()
  const dirs = new Set()
  const files = new Set()
  let pax = null
  let off = 0

  while (off + 512 <= tar.length) {
    const hdr = tar.subarray(off, off + 512)
    if (hdr.every((b) => b === 0)) {
      if (pax) throw Error('Dangling PAX extended header at end of archive')
      break
    }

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
    if (!Number.isSafeInteger(size) || size < 0) throw Error('Invalid tar entry size')
    const dataStart = off + 512
    const dataEnd = dataStart + size
    const paddedEnd = dataStart + Math.ceil(size / 512) * 512
    if (paddedEnd > tar.length) throw Error('Truncated tar entry payload')

    if (typeflag === 'x') {
      if (pax) throw Error('Unexpected nested PAX extended header')
      pax = parsePaxRecords(tar.subarray(dataStart, dataEnd))
      off = paddedEnd
      continue
    }

    if (typeflag !== '0' && typeflag !== '5') {
      throw Error(`Unsupported or unsafe tar entry type: ${typeflag}`)
    }

    const rawPath = pax?.path ?? (prefix ? `${prefix}/${name}` : name)
    pax = null
    const relPath = validateRelPath(rawPath, { allowTrailingSlash: typeflag === '5' })
    const foldedKey = relPath.toLowerCase()

    if (seen.has(foldedKey)) throw Error(`Duplicate tar entry: ${relPath}`)
    seen.add(foldedKey)

    const parts = foldedKey.split('/')
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/')
      if (files.has(parent)) throw Error(`Tar entry parent conflicts with file: ${parent}`)
    }

    if (typeflag === '5') {
      if (size !== 0) throw Error(`Directory tar entry must have zero size: ${relPath}`)
      if (files.has(foldedKey)) throw Error(`Tar directory conflicts with file: ${relPath}`)
      dirs.add(foldedKey)
      entries.push({ path: relPath, type: 'dir', mode: 0o755 })
    } else {
      if (dirs.has(foldedKey)) throw Error(`Tar file conflicts with directory: ${relPath}`)
      files.add(foldedKey)
      const mode = (rawMode & 0o111) !== 0 ? 0o755 : 0o644
      entries.push({
        path: relPath,
        type: 'file',
        mode,
        data: Buffer.from(tar.subarray(dataStart, dataEnd)),
      })
    }

    off = paddedEnd
  }

  return entries
}

export function extractCodexArchive(gzBuffer, destDir, expectedSha256) {
  if (expectedSha256) {
    const actual = sha256Hex(gzBuffer)
    if (actual !== expectedSha256) {
      throw Error(`Codex archive SHA-256 mismatch: expected ${expectedSha256}, got ${actual}`)
    }
  }
  const entries = parseTarGz(gzBuffer)
  assertNoSymlinkChain(destDir)
  mkdirSync(destDir, { recursive: true, mode: 0o755 })
  assertNoSymlinkChain(destDir)

  for (const entry of entries) {
    const outPath = join(destDir, ...entry.path.split('/'))
    if (entry.type === 'dir') {
      mkdirSync(outPath, { recursive: true, mode: 0o755 })
    } else {
      mkdirSync(dirname(outPath), { recursive: true, mode: 0o755 })
      writeFileSync(outPath, entry.data, { flag: 'wx', mode: entry.mode })
      if (process.platform !== 'win32') chmodSync(outPath, entry.mode)
    }
  }
  return entries
}

function collectPackageEntries(pkgDir) {
  const files = []
  const dirs = []
  function walk(currentDir, relPrefix) {
    for (const name of readdirSync(currentDir)) {
      validateSegment(name)
      const fullPath = join(currentDir, name)
      const info = lstatSync(fullPath)
      if (info.isSymbolicLink()) throw Error(`Symbolic link not allowed in Codex package: ${fullPath}`)
      const rel = relPrefix ? `${relPrefix}/${name}` : name
      if (info.isDirectory()) {
        dirs.push(rel)
        walk(fullPath, rel)
      } else if (info.isFile()) {
        if (info.nlink !== 1) throw Error(`Hardlinked file not allowed in Codex package: ${fullPath}`)
        files.push(rel)
      } else {
        throw Error(`Unsupported file type in Codex package: ${fullPath}`)
      }
    }
  }
  walk(pkgDir, '')
  files.sort()
  dirs.sort()
  return { files, dirs }
}

function assertRegularFile(pkgDir, relPath, { requireExecutable = false } = {}) {
  const normalized = validateRelPath(relPath)
  const fullPath = join(pkgDir, ...normalized.split('/'))
  const baseResolved = resolve(pkgDir)
  const fileResolved = resolve(fullPath)
  if (!fileResolved.startsWith(baseResolved + sep)) {
    throw Error(`Codex manifest path escapes package directory: ${relPath}`)
  }
  const info = stat(fullPath)
  if (!info || info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || info.size <= 0) {
    throw Error(`Missing or invalid Codex package file: ${normalized}`)
  }
  if (requireExecutable && process.platform !== 'win32' && (info.mode & 0o111) === 0) {
    throw Error(`Codex executable lacks execute permission: ${normalized}`)
  }
  return normalized
}

function assertDirectoryWithFiles(pkgDir, relPath, { requireNonEmpty = false, requireExecutable = false } = {}) {
  const normalized = validateRelPath(relPath)
  const fullPath = join(pkgDir, ...normalized.split('/'))
  const baseResolved = resolve(pkgDir)
  const dirResolved = resolve(fullPath)
  if (!dirResolved.startsWith(baseResolved + sep)) {
    throw Error(`Codex manifest directory escapes package directory: ${relPath}`)
  }
  const info = stat(fullPath)
  if (!info || info.isSymbolicLink() || !info.isDirectory()) {
    throw Error(`Missing or invalid Codex package directory: ${normalized}`)
  }
  const children = readdirSync(fullPath)
  let fileCount = 0
  for (const name of children) {
    validateSegment(name)
    const childPath = join(fullPath, name)
    const childInfo = stat(childPath)
    if (!childInfo || childInfo.isSymbolicLink()) {
      throw Error(`Invalid or linked entry in Codex directory ${normalized}: ${name}`)
    }
    if (childInfo.isFile()) {
      if (childInfo.nlink !== 1 || childInfo.size <= 0) {
        throw Error(`Invalid file in Codex directory ${normalized}: ${name}`)
      }
      if (requireExecutable && process.platform !== 'win32' && (childInfo.mode & 0o111) === 0) {
        throw Error(`Executable lacks execute permission in ${normalized}: ${name}`)
      }
      fileCount++
    }
  }
  if (requireNonEmpty && fileCount === 0) {
    throw Error(`Codex package directory is empty: ${normalized}`)
  }
  return normalized
}

export function validateCodexManifest(pkgDir, expectedTarget) {
  assertNoSymlinkChain(pkgDir)
  const pkgStat = stat(pkgDir)
  if (!pkgStat || pkgStat.isSymbolicLink() || !pkgStat.isDirectory()) {
    throw Error(`Codex package directory does not exist: ${pkgDir}`)
  }
  const manifestRel = assertRegularFile(pkgDir, 'codex-package.json')
  const manifest = JSON.parse(readFileSync(join(pkgDir, manifestRel), 'utf8'))
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw Error('Invalid codex-package.json object')
  }
  if (manifest.layoutVersion !== 1) {
    throw Error(`Unsupported codex-package.json layoutVersion: ${manifest.layoutVersion}`)
  }
  if (manifest.version !== CODEX_VERSION) {
    throw Error(`Unexpected codex-package.json version: ${manifest.version}`)
  }
  if (manifest.target !== expectedTarget) {
    throw Error(`Unexpected codex-package.json target: ${manifest.target} (expected ${expectedTarget})`)
  }
  if (manifest.variant !== CODEX_VARIANT) {
    throw Error(`Unexpected codex-package.json variant: ${manifest.variant}`)
  }

  const entrypoint = assertRegularFile(pkgDir, manifest.entrypoint, { requireExecutable: true })
  const execServer = assertRegularFile(pkgDir, manifest.execServer, { requireExecutable: true })
  const pathDir = assertDirectoryWithFiles(pkgDir, manifest.pathDir, {
    requireNonEmpty: true,
    requireExecutable: true,
  })

  let resourcesDir
  if (expectedTarget.includes('windows') && manifest.resourcesDir == null) {
    throw Error('Missing resourcesDir in Windows codex-package.json')
  }
  if (manifest.resourcesDir != null) {
    resourcesDir = assertDirectoryWithFiles(pkgDir, manifest.resourcesDir)
  }

  // Verify all siblings in entrypoint's bin/ directory exist cleanly without hardcoding .exe.
  const binDir = dirname(entrypoint).replace(/\\/g, '/')
  if (binDir && binDir !== '.') {
    assertDirectoryWithFiles(pkgDir, binDir, { requireNonEmpty: true, requireExecutable: true })
  }

  const { files } = collectPackageEntries(pkgDir)
  return {
    manifest: {
      layoutVersion: 1,
      version: manifest.version,
      target: manifest.target,
      variant: manifest.variant,
      entrypoint,
      execServer,
      pathDir,
      ...(resourcesDir ? { resourcesDir } : {}),
    },
    files,
  }
}

export async function ensureCodexPackage({
  platform = process.platform,
  arch = process.arch,
  cacheDir = resolve('.scratch/codex'),
  fetchImpl = fetch,
} = {}) {
  const targetInfo = resolveCodexTarget(platform, arch)
  const versionDir = join(cacheDir, CODEX_VERSION, targetInfo.target)
  const archivePath = join(versionDir, targetInfo.archiveName)
  const packageDir = join(versionDir, 'package')

  assertNoSymlinkChain(cacheDir)
  mkdirSync(versionDir, { recursive: true, mode: 0o755 })
  assertNoSymlinkChain(versionDir)

  let gzBuffer
  const existingArchive = stat(archivePath)
  if (existingArchive) {
    if (existingArchive.isSymbolicLink() || !existingArchive.isFile() || existingArchive.nlink !== 1) {
      throw Error(`Invalid cached Codex archive: ${archivePath}`)
    }
    gzBuffer = readFileSync(archivePath)
    const actual = sha256Hex(gzBuffer)
    if (actual !== targetInfo.sha256) {
      throw Error(`Cached Codex archive SHA-256 mismatch: expected ${targetInfo.sha256}, got ${actual}`)
    }
  } else {
    const response = await fetchImpl(targetInfo.url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(180_000),
    })
    if (!response.ok) {
      throw Error(`Cannot download Codex package (${response.status}): ${targetInfo.url}`)
    }
    gzBuffer = Buffer.from(await response.arrayBuffer())
    const actual = sha256Hex(gzBuffer)
    if (actual !== targetInfo.sha256) {
      throw Error(`Downloaded Codex archive SHA-256 mismatch: expected ${targetInfo.sha256}, got ${actual}`)
    }
    const tmpArchive = join(versionDir, `.tmp-${process.pid}-${Date.now()}-${targetInfo.archiveName}`)
    writeFileSync(tmpArchive, gzBuffer, { flag: 'wx' })
    renameSync(tmpArchive, archivePath)
  }

  let needsExtract = !stat(packageDir)
  if (!needsExtract) {
    try {
      validateCodexManifest(packageDir, targetInfo.target)
    } catch {
      needsExtract = true
    }
  }

  if (needsExtract) {
    const stageDir = mkdtempSync(join(versionDir, '.extract-'))
    try {
      extractCodexArchive(gzBuffer, stageDir, targetInfo.sha256)
      validateCodexManifest(stageDir, targetInfo.target)
      rmSync(packageDir, { recursive: true, force: true })
      renameSync(stageDir, packageDir)
    } catch (error) {
      rmSync(stageDir, { recursive: true, force: true })
      throw error
    }
  }

  const validated = validateCodexManifest(packageDir, targetInfo.target)
  return { ...targetInfo, archivePath, packageDir, ...validated }
}

export function stageCodexPackage(
  root,
  target = resolveCodexTarget(),
  cacheDir = resolve('.scratch/codex'),
  requirePresent = false,
  { expectedSha256 } = {},
) {
  const targetInfo = resolveTargetDescriptor(target)
  const expectedArchiveSha = expectedSha256 ?? targetInfo.sha256
  const versionDir = join(cacheDir, CODEX_VERSION, targetInfo.target)
  const archivePath = join(versionDir, targetInfo.archiveName)
  const packageDir = join(versionDir, 'package')

  assertNoSymlinkChain(root)
  const archiveStat = stat(archivePath)
  if (!archiveStat) {
    if (requirePresent) {
      throw Error(
        `Missing cached Codex archive at ${archivePath}. Run "pnpm --filter free-desktop run licenses" first.`,
      )
    }
    return null
  }
  if (archiveStat.isSymbolicLink() || !archiveStat.isFile() || archiveStat.nlink !== 1) {
    throw Error(`Invalid cached Codex archive: ${archivePath}`)
  }

  const gzBuffer = readFileSync(archivePath)
  const archiveSha = sha256Hex(gzBuffer)
  if (archiveSha !== expectedArchiveSha) {
    throw Error(`Cached Codex archive SHA-256 mismatch: expected ${expectedArchiveSha}, got ${archiveSha}`)
  }

  const expectedEntries = parseTarGz(gzBuffer)
  const expectedFiles = new Map()
  for (const entry of expectedEntries) {
    if (entry.type === 'file') {
      expectedFiles.set(entry.path, { sha256: sha256Hex(entry.data), mode: entry.mode })
    }
  }

  let pkgMatchesArchive = false
  if (stat(packageDir)) {
    try {
      const { files } = validateCodexManifest(packageDir, targetInfo.target)
      if (files.length === expectedFiles.size) {
        pkgMatchesArchive = files.every((rel) => {
          const expected = expectedFiles.get(rel)
          if (!expected) return false
          const bytes = readFileSync(join(packageDir, ...rel.split('/')))
          return sha256Hex(bytes) === expected.sha256
        })
      }
    } catch {
      pkgMatchesArchive = false
    }
  }

  if (!pkgMatchesArchive) {
    const stageDir = mkdtempSync(join(versionDir, '.extract-'))
    try {
      extractCodexArchive(gzBuffer, stageDir, expectedArchiveSha)
      validateCodexManifest(stageDir, targetInfo.target)
      rmSync(packageDir, { recursive: true, force: true })
      renameSync(stageDir, packageDir)
    } catch (error) {
      rmSync(stageDir, { recursive: true, force: true })
      throw error
    }
  }

  const { manifest, files } = validateCodexManifest(packageDir, targetInfo.target)
  const destRoot = join(root, 'codex')
  assertNoSymlinkChain(destRoot)
  mkdirSync(destRoot, { recursive: true, mode: 0o755 })

  const checksums = {}
  for (const rel of files) {
    const srcPath = join(packageDir, ...rel.split('/'))
    const dstPath = join(destRoot, ...rel.split('/'))
    mkdirSync(dirname(dstPath), { recursive: true, mode: 0o755 })
    copyFileSync(srcPath, dstPath)
    const expected = expectedFiles.get(rel)
    if (!expected) throw Error(`Unexpected extra file in Codex package: ${rel}`)
    if (process.platform !== 'win32') chmodSync(dstPath, expected.mode)
    const stagedBytes = readFileSync(dstPath)
    const stagedSha = sha256Hex(stagedBytes)
    if (stagedSha !== expected.sha256) {
      throw Error(`Staged Codex file SHA-256 verification failed: ${rel}`)
    }
    checksums[rel] = stagedSha
  }

  if (manifest.resourcesDir) {
    mkdirSync(join(destRoot, ...manifest.resourcesDir.split('/')), { recursive: true, mode: 0o755 })
  }
  // Re-validate staged runtime/codex directory after copy.
  validateCodexManifest(destRoot, targetInfo.target)

  return {
    version: manifest.version,
    target: manifest.target,
    variant: manifest.variant,
    entrypoint: manifest.entrypoint,
    files: checksums,
  }
}

async function fetchGitHubReleaseStream(initialUrl, isAllowedUrl, fetchImpl = fetch) {
  let current = initialUrl
  for (let hop = 0; hop <= 5; hop++) {
    if (!isAllowedUrl(current, hop === 0)) {
      throw Error(`Disallowed Codex download URL: ${new URL(current).origin}`)
    }
    const response = await fetchImpl(current, {
      redirect: 'manual',
      credentials: 'omit',
      headers: { 'Accept-Encoding': 'identity' },
      signal: AbortSignal.timeout(300_000),
    })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel()
      const loc = response.headers.get('location')
      if (!loc) throw Error('Redirect without Location header')
      current = new URL(loc, current).href
      continue
    }
    if (!response.ok || !response.body) {
      throw Error(`Cannot download Codex package (${response.status}): ${initialUrl}`)
    }
    return response.body
  }
  throw Error(`Too many redirects downloading ${initialUrl}`)
}

export async function refreshCodexReleaseCatalog({
  outputPath = join(import.meta.dirname, 'src/codex-release-catalog.json'),
  cacheDir = join(import.meta.dirname, '.scratch/codex'),
  fetchImpl = fetch,
} = {}) {
  const { inspectTarGzStream } = await import('./src/codex-archive.ts')
  const { isAllowedCodexDownloadUrl, parseCodexReleaseCatalog } = await import('./src/codex-release.ts')
  const { Readable } = await import('node:stream')
  const targets = {}

  for (const [platformKey, entry] of Object.entries(CODEX_TARGETS)) {
    const [platform, arch] = platformKey.split(':')
    const targetInfo = resolveCodexTarget(platform, arch)
    const cachedArchive = join(cacheDir, CODEX_VERSION, targetInfo.target, targetInfo.archiveName)
    let inspected

    const cachedStat = stat(cachedArchive)
    if (cachedStat?.isFile() && !cachedStat.isSymbolicLink() && cachedStat.nlink === 1) {
      console.log(`Inspecting cached ${platformKey} (${targetInfo.archiveName})...`)
      inspected = await inspectTarGzStream(cachedArchive, {
        expectedArchiveSha256: targetInfo.sha256,
        capturePaths: ['codex-package.json'],
      })
    } else {
      console.log(`Streaming ${platformKey} (${targetInfo.archiveName}) from GitHub Releases...`)
      const webStream = await fetchGitHubReleaseStream(targetInfo.url, isAllowedCodexDownloadUrl, fetchImpl)
      const nodeStream = Readable.fromWeb(webStream)
      inspected = await inspectTarGzStream(nodeStream, {
        expectedArchiveSha256: targetInfo.sha256,
        capturePaths: ['codex-package.json'],
      })
    }

    const manifestEntry = inspected.entries.find((e) => e.type === 'file' && e.path === 'codex-package.json')
    if (!manifestEntry || manifestEntry.type !== 'file' || !manifestEntry.text) {
      throw Error(`Missing codex-package.json in ${targetInfo.archiveName}`)
    }
    const manifest = JSON.parse(manifestEntry.text)
    if (
      manifest.layoutVersion !== 1 ||
      manifest.version !== CODEX_VERSION ||
      manifest.target !== targetInfo.target ||
      manifest.variant !== CODEX_VARIANT
    ) {
      throw Error(`Invalid codex-package.json metadata in ${targetInfo.archiveName}`)
    }

    const files = inspected.entries
      .filter((e) => e.type === 'file')
      .map((e) => ({
        path: e.path,
        size: e.size,
        sha256: e.sha256,
        executable: e.executable,
      }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

    targets[platformKey] = {
      target: entry.target,
      archive: {
        name: targetInfo.archiveName,
        size: inspected.archiveSize,
        sha256: inspected.archiveSha256,
        expandedSize: inspected.expandedSize,
      },
      manifest: {
        layoutVersion: 1,
        entrypoint: manifest.entrypoint,
        execServer: manifest.execServer,
        pathDir: manifest.pathDir,
        ...(manifest.resourcesDir ? { resourcesDir: manifest.resourcesDir } : {}),
      },
      files,
    }
    console.log(
      `  OK ${platformKey}: archive=${inspected.archiveSize}B expanded=${inspected.expandedSize}B files=${files.length}`,
    )
  }

  const catalog = parseCodexReleaseCatalog({
    format: 'free-codex-runtime-1',
    version: CODEX_VERSION,
    tag: CODEX_RELEASE_TAG,
    variant: CODEX_VARIANT,
    licenses: {
      codex: CODEX_LICENSE,
      ripgrep: RIPGREP_LICENSE,
      ripgrepVersion: RIPGREP_VERSION,
    },
    targets,
  })
  writeFileSync(outputPath, JSON.stringify(catalog, null, 2) + '\n', 'utf8')
  return catalog
}

if (import.meta.main) {
  if (process.argv.includes('--refresh-manifest')) {
    await refreshCodexReleaseCatalog()
    console.log('Updated src/codex-release-catalog.json for all 6 Codex targets.')
  } else {
    const pkg = await ensureCodexPackage()
    console.log(`Staged ${pkg.archiveName} (${pkg.target}) at ${relative(process.cwd(), pkg.packageDir)}`)
  }
}
