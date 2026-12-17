import { createHash } from 'node:crypto'
import { accessSync, constants as fsConstants, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { dirname, isAbsolute, join, sep } from 'node:path'
import { assertNoSymlinkChain, validateSegment } from './codex-archive.ts'
import type { CodexTargetRelease } from './codex-release.ts'

const NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0
const HASH_CHUNK_BYTES = 1024 * 1024 // 1 MiB streaming chunks

export type FileFingerprint = {
  readonly size: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
  readonly ino: bigint
  readonly dev: bigint
  readonly nlink: bigint
}

export type VerifiedCodexPackage = {
  readonly pkgReal: string
  readonly version: string
  readonly target: string
  readonly archiveSha256: string
  readonly entrypointPath: string
  readonly execServerPath: string
  readonly pathDirPath: string
  readonly resourcesDirPath?: string
  readonly fingerprints: ReadonlyMap<string, FileFingerprint>
}

export type CodexVerifyFailureReason =
  | 'missing'
  | 'unsafe_path'
  | 'manifest_invalid'
  | 'file_missing'
  | 'extra_file'
  | 'size_mismatch'
  | 'hash_mismatch'
  | 'permission_denied'
  | 'fingerprint_changed'
  | 'io_error'

export type CodexVerifyResult =
  | { ok: true; verified: VerifiedCodexPackage }
  | { ok: false; reason: CodexVerifyFailureReason; detail?: string }

function errnoCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined
}

function classifyFsError(error: unknown): 'file_missing' | 'io_error' {
  const code = errnoCode(error)
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'file_missing'
  return 'io_error'
}

function collectExactPackageFiles(
  pkgReal: string,
): { ok: true; files: Map<string, { fullPath: string; fingerprint: FileFingerprint }> }
  | { ok: false; reason: 'unsafe_path' | 'file_missing' | 'io_error'; detail: string } {
  const files = new Map<string, { fullPath: string; fingerprint: FileFingerprint }>()

  function walk(
    dirPath: string,
    relPrefix: string,
  ): { ok: true } | { ok: false; reason: 'unsafe_path' | 'file_missing' | 'io_error'; detail: string } {
    let names: string[]
    try {
      names = readdirSync(dirPath)
    } catch (error) {
      return { ok: false, reason: classifyFsError(error), detail: relPrefix || '.' }
    }
    for (const name of names) {
      try {
        validateSegment(name)
      } catch {
        return { ok: false, reason: 'unsafe_path', detail: name }
      }
      const fullPath = join(dirPath, name)
      const rel = relPrefix ? `${relPrefix}/${name}` : name
      let st
      try {
        st = lstatSync(fullPath, { bigint: true })
      } catch (error) {
        return { ok: false, reason: classifyFsError(error), detail: rel }
      }
      if (st.isSymbolicLink()) {
        return { ok: false, reason: 'unsafe_path', detail: rel }
      }
      if (st.isDirectory()) {
        const sub = walk(fullPath, rel)
        if (!sub.ok) return sub
      } else if (st.isFile()) {
        if (st.nlink !== 1n) {
          return { ok: false, reason: 'unsafe_path', detail: rel }
        }
        files.set(rel, {
          fullPath,
          fingerprint: {
            size: st.size,
            mtimeNs: st.mtimeNs,
            ctimeNs: st.ctimeNs,
            ino: st.ino,
            dev: st.dev,
            nlink: st.nlink,
          },
        })
      } else {
        return { ok: false, reason: 'unsafe_path', detail: rel }
      }
    }
    return { ok: true }
  }

  const res = walk(pkgReal, '')
  if (!res.ok) return res
  return { ok: true, files }
}

function resolveSafeRoot(
  pkgDir: string,
  trustedRoot?: string,
): { ok: true; pkgReal: string } | { ok: false; reason: 'missing' | 'unsafe_path' | 'io_error' } {
  if (!pkgDir || !isAbsolute(pkgDir)) return { ok: false, reason: 'unsafe_path' }
  let st
  try {
    st = lstatSync(pkgDir)
  } catch (error) {
    return { ok: false, reason: errnoCode(error) === 'ENOENT' ? 'missing' : 'io_error' }
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, reason: 'unsafe_path' }
  try {
    if (trustedRoot) {
      assertNoSymlinkChain(pkgDir, trustedRoot)
    }
    const pkgReal = realpathSync.native(pkgDir)
    const realStat = lstatSync(pkgReal)
    if (realStat.isSymbolicLink() || !realStat.isDirectory()) return { ok: false, reason: 'unsafe_path' }
    if (trustedRoot) {
      const trustedReal = realpathSync.native(trustedRoot)
      if (pkgReal !== trustedReal && !pkgReal.startsWith(trustedReal + sep)) {
        return { ok: false, reason: 'unsafe_path' }
      }
    }
    return { ok: true, pkgReal }
  } catch (error) {
    const code = errnoCode(error)
    if (code === 'ENOENT') return { ok: false, reason: 'missing' }
    return { ok: false, reason: code ? 'io_error' : 'unsafe_path' }
  }
}

function resolveContainedDir(pkgReal: string, relDir: string): string | null {
  const full = join(pkgReal, ...relDir.split('/'))
  let st
  try {
    st = lstatSync(full)
  } catch {
    return null
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return null
  try {
    assertNoSymlinkChain(full, pkgReal)
    const resolved = realpathSync.native(full)
    return resolved.startsWith(pkgReal + sep) ? resolved : null
  } catch {
    return null
  }
}

function validateManifestJson(manifestPath: string, release: CodexTargetRelease): boolean {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    return false
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const m = raw as Record<string, unknown>
  if (
    m.layoutVersion !== release.manifest.layoutVersion ||
    m.version !== release.version ||
    m.target !== release.target ||
    m.variant !== release.variant ||
    m.entrypoint !== release.manifest.entrypoint ||
    m.execServer !== release.manifest.execServer ||
    m.pathDir !== release.manifest.pathDir
  ) {
    return false
  }
  if ((release.manifest.resourcesDir ?? undefined) !== (m.resourcesDir ?? undefined)) {
    return false
  }
  return true
}

function checkExactInventoryAndPermissions(
  pkgReal: string,
  actualFiles: Map<string, { fullPath: string; fingerprint: FileFingerprint }>,
  release: CodexTargetRelease,
): { ok: true; pathDirPath: string; resourcesDirPath?: string } | { ok: false; reason: CodexVerifyFailureReason; detail: string } {
  const expectedByPath = new Map(release.files.map((f) => [f.path, f]))

  for (const actualPath of actualFiles.keys()) {
    if (!expectedByPath.has(actualPath)) {
      return { ok: false, reason: 'extra_file', detail: actualPath }
    }
  }

  for (const spec of release.files) {
    const found = actualFiles.get(spec.path)
    if (!found) {
      return { ok: false, reason: 'file_missing', detail: spec.path }
    }
    if (found.fingerprint.size !== BigInt(spec.size)) {
      return { ok: false, reason: 'size_mismatch', detail: spec.path }
    }
    try {
      const resolved = realpathSync.native(found.fullPath)
      if (!resolved.startsWith(pkgReal + sep)) {
        return { ok: false, reason: 'unsafe_path', detail: spec.path }
      }
    } catch (error) {
      return { ok: false, reason: classifyFsError(error), detail: spec.path }
    }
    if (spec.executable && process.platform !== 'win32') {
      try {
        accessSync(found.fullPath, fsConstants.X_OK)
      } catch {
        return { ok: false, reason: 'permission_denied', detail: spec.path }
      }
    }
  }

  // Verify declared manifest directories exist (including empty macOS codex-resources/).
  const pathDirPath = resolveContainedDir(pkgReal, release.manifest.pathDir)
  const resourcesDirPath = release.manifest.resourcesDir
    ? resolveContainedDir(pkgReal, release.manifest.resourcesDir)
    : undefined
  if (!pathDirPath) {
    return { ok: false, reason: 'manifest_invalid', detail: release.manifest.pathDir }
  }
  if (release.manifest.resourcesDir && !resourcesDirPath) {
    return { ok: false, reason: 'manifest_invalid', detail: release.manifest.resourcesDir }
  }

  // Reject stray empty directories not expected as parents of catalog files or manifest dirs.
  const allowedDirs = new Set<string>()
  const addAncestors = (rel: string) => {
    let cur = dirname(rel).replace(/\\/g, '/')
    while (cur && cur !== '.') {
      allowedDirs.add(cur)
      cur = dirname(cur).replace(/\\/g, '/')
    }
  }
  for (const spec of release.files) addAncestors(spec.path)
  allowedDirs.add(release.manifest.pathDir)
  addAncestors(release.manifest.pathDir)
  if (release.manifest.resourcesDir) {
    allowedDirs.add(release.manifest.resourcesDir)
    addAncestors(release.manifest.resourcesDir)
  }

  function checkNoExtraDirs(
    dirPath: string,
    relPrefix: string,
  ): { ok: true } | { ok: false; reason: 'extra_file' | 'file_missing' | 'io_error'; detail: string } {
    let names: string[]
    try {
      names = readdirSync(dirPath)
    } catch (error) {
      return { ok: false, reason: classifyFsError(error), detail: relPrefix || '.' }
    }
    for (const name of names) {
      const fullPath = join(dirPath, name)
      const rel = relPrefix ? `${relPrefix}/${name}` : name
      let st
      try {
        st = lstatSync(fullPath)
      } catch (error) {
        return { ok: false, reason: classifyFsError(error), detail: rel }
      }
      if (st.isDirectory()) {
        if (!allowedDirs.has(rel)) return { ok: false, reason: 'extra_file', detail: rel }
        const sub = checkNoExtraDirs(fullPath, rel)
        if (!sub.ok) return sub
      }
    }
    return { ok: true }
  }

  const dirCheck = checkNoExtraDirs(pkgReal, '')
  if (!dirCheck.ok) return dirCheck

  return { ok: true, pathDirPath, ...(resourcesDirPath ? { resourcesDirPath } : {}) }
}

async function hashFileStreaming(
  filePath: string,
  expectedSize: number,
  signal?: AbortSignal,
): Promise<{ ok: true; sha256: string; fingerprint: FileFingerprint } | { ok: false; reason: CodexVerifyFailureReason }> {
  if (signal?.aborted) throw Error('cancelled')
  let handle: FileHandle
  try {
    handle = await open(filePath, fsConstants.O_RDONLY | NOFOLLOW)
  } catch (error) {
    return { ok: false, reason: classifyFsError(error) }
  }
  try {
    const pre = await handle.stat({ bigint: true })
    if (!pre.isFile() || pre.nlink !== 1n) return { ok: false, reason: 'unsafe_path' }
    if (pre.size !== BigInt(expectedSize)) return { ok: false, reason: 'size_mismatch' }

    const hash = createHash('sha256')
    const chunk = Buffer.allocUnsafe(Math.min(Math.max(expectedSize, 1), HASH_CHUNK_BYTES))
    let at = 0
    while (at < expectedSize) {
      if (signal?.aborted) throw Error('cancelled')
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, expectedSize - at), at)
      if (!bytesRead) return { ok: false, reason: 'size_mismatch' }
      hash.update(chunk.subarray(0, bytesRead))
      at += bytesRead
    }
    const post = await handle.stat({ bigint: true })
    if (
      post.size !== pre.size ||
      post.nlink !== 1n ||
      post.ino !== pre.ino ||
      post.dev !== pre.dev ||
      post.mtimeNs !== pre.mtimeNs ||
      post.ctimeNs !== pre.ctimeNs
    ) {
      return { ok: false, reason: 'fingerprint_changed' }
    }
    return {
      ok: true,
      sha256: hash.digest('hex'),
      fingerprint: {
        size: post.size,
        mtimeNs: post.mtimeNs,
        ctimeNs: post.ctimeNs,
        ino: post.ino,
        dev: post.dev,
        nlink: post.nlink,
      },
    }
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.message === 'cancelled')) {
      throw Error('cancelled')
    }
    return { ok: false, reason: classifyFsError(error) }
  } finally {
    await handle.close().catch(() => {})
  }
}

/**
 * Full async streaming verification of an installed Codex package against the
 * compiled release catalog (exact file set + per-file SHA-256 + manifest match).
 * Total function: never throws except `Error('cancelled')` on abort.
 */
export async function verifyCodexPackageFull(
  pkgDir: string,
  release: CodexTargetRelease,
  signal?: AbortSignal,
  trustedRoot?: string,
): Promise<CodexVerifyResult> {
  if (signal?.aborted) throw Error('cancelled')

  const root = resolveSafeRoot(pkgDir, trustedRoot)
  if (!root.ok) return root
  const { pkgReal } = root

  const collected = collectExactPackageFiles(pkgReal)
  if (!collected.ok) return collected

  const invCheck = checkExactInventoryAndPermissions(pkgReal, collected.files, release)
  if (!invCheck.ok) return invCheck

  const manifestEntry = collected.files.get('codex-package.json')
  if (!manifestEntry || !validateManifestJson(manifestEntry.fullPath, release)) {
    return { ok: false, reason: 'manifest_invalid', detail: 'codex-package.json' }
  }

  const fingerprints = new Map<string, FileFingerprint>()
  for (const spec of release.files) {
    if (signal?.aborted) throw Error('cancelled')
    const entry = collected.files.get(spec.path)!
    const hashed = await hashFileStreaming(entry.fullPath, spec.size, signal)
    if (!hashed.ok) return { ok: false, reason: hashed.reason, detail: spec.path }
    if (hashed.sha256 !== spec.sha256) {
      return { ok: false, reason: 'hash_mismatch', detail: spec.path }
    }
    fingerprints.set(spec.path, hashed.fingerprint)
  }

  let entrypointPath: string
  let execServerPath: string
  try {
    entrypointPath = realpathSync.native(collected.files.get(release.manifest.entrypoint)!.fullPath)
    execServerPath = realpathSync.native(collected.files.get(release.manifest.execServer)!.fullPath)
  } catch (error) {
    return { ok: false, reason: classifyFsError(error), detail: 'entrypoint' }
  }

  return {
    ok: true,
    verified: {
      pkgReal,
      version: release.version,
      target: release.target,
      archiveSha256: release.archive.sha256,
      entrypointPath,
      execServerPath,
      pathDirPath: invCheck.pathDirPath,
      ...(invCheck.resourcesDirPath ? { resourcesDirPath: invCheck.resourcesDirPath } : {}),
      fingerprints,
    },
  }
}

/**
 * Fast per-spawn integrity check: verifies safe root, exact file set (blocking
 * DLL planting), required manifest directories (including empty macOS
 * codex-resources/), execute bits on Unix, and identical bigint lstat
 * fingerprints (`size`, `mtimeNs`, `ctimeNs`, `ino`, `dev`, `nlink`).
 * Total function: never throws.
 */
export function verifyCodexFingerprints(
  verified: VerifiedCodexPackage,
  release: CodexTargetRelease,
  trustedRoot?: string,
): { ok: true } | { ok: false; reason: CodexVerifyFailureReason; detail?: string } {
  const root = resolveSafeRoot(verified.pkgReal, trustedRoot)
  if (!root.ok) return root
  if (root.pkgReal !== verified.pkgReal) {
    return { ok: false, reason: 'unsafe_path', detail: 'root_changed' }
  }

  const collected = collectExactPackageFiles(verified.pkgReal)
  if (!collected.ok) return collected

  const invCheck = checkExactInventoryAndPermissions(verified.pkgReal, collected.files, release)
  if (!invCheck.ok) return invCheck

  for (const spec of release.files) {
    const prev = verified.fingerprints.get(spec.path)
    const cur = collected.files.get(spec.path)
    if (!prev || !cur) {
      return { ok: false, reason: 'file_missing', detail: spec.path }
    }
    if (
      cur.fingerprint.size !== prev.size ||
      cur.fingerprint.mtimeNs !== prev.mtimeNs ||
      cur.fingerprint.ctimeNs !== prev.ctimeNs ||
      cur.fingerprint.ino !== prev.ino ||
      cur.fingerprint.dev !== prev.dev ||
      cur.fingerprint.nlink !== 1n
    ) {
      return { ok: false, reason: 'fingerprint_changed', detail: spec.path }
    }
  }

  return { ok: true }
}
