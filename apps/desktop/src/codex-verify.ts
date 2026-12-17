import { createHash } from 'node:crypto'
import { accessSync, constants as fsConstants, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { dirname, isAbsolute, join, sep } from 'node:path'
import { assertNoSymlinkChain, validateSegment } from './codex-archive.ts'
import type { CodexTargetRelease } from './codex-release.ts'

const NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0
const HASH_CHUNK_BYTES = 1024 * 1024 // 1 MiB streaming chunks

export type FileFingerprint = {
  readonly size: number
  readonly mtimeMs: number
  readonly ino: number
  readonly nlink: number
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

export type CodexVerifyResult =
  | { ok: true; verified: VerifiedCodexPackage }
  | { ok: false; reason: CodexVerifyFailureReason; detail?: string }

function collectExactPackageFiles(
  pkgReal: string,
): { ok: true; files: Map<string, { fullPath: string; fingerprint: FileFingerprint; mode: number }> }
  | { ok: false; reason: 'unsafe_path'; detail: string } {
  const files = new Map<string, { fullPath: string; fingerprint: FileFingerprint; mode: number }>()

  function walk(dirPath: string, relPrefix: string): { ok: true } | { ok: false; reason: 'unsafe_path'; detail: string } {
    let names: string[]
    try {
      names = readdirSync(dirPath)
    } catch {
      return { ok: false, reason: 'unsafe_path', detail: relPrefix || '.' }
    }
    for (const name of names) {
      try {
        validateSegment(name)
      } catch {
        return { ok: false, reason: 'unsafe_path', detail: name }
      }
      const fullPath = join(dirPath, name)
      const st = lstatSync(fullPath, { throwIfNoEntry: false })
      if (!st || st.isSymbolicLink()) {
        return { ok: false, reason: 'unsafe_path', detail: relPrefix ? `${relPrefix}/${name}` : name }
      }
      const rel = relPrefix ? `${relPrefix}/${name}` : name
      if (st.isDirectory()) {
        const sub = walk(fullPath, rel)
        if (!sub.ok) return sub
      } else if (st.isFile()) {
        if (st.nlink !== 1) {
          return { ok: false, reason: 'unsafe_path', detail: rel }
        }
        files.set(rel, {
          fullPath,
          fingerprint: {
            size: st.size,
            mtimeMs: st.mtimeMs,
            ino: st.ino,
            nlink: st.nlink,
          },
          mode: st.mode,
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

function resolveSafeRoot(pkgDir: string): { ok: true; pkgReal: string } | { ok: false; reason: 'missing' | 'unsafe_path' } {
  if (!pkgDir || !isAbsolute(pkgDir)) return { ok: false, reason: 'unsafe_path' }
  const st = lstatSync(pkgDir, { throwIfNoEntry: false })
  if (!st) return { ok: false, reason: 'missing' }
  if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, reason: 'unsafe_path' }
  try {
    assertNoSymlinkChain(pkgDir)
    const pkgReal = realpathSync.native(pkgDir)
    const realStat = lstatSync(pkgReal)
    if (realStat.isSymbolicLink() || !realStat.isDirectory()) return { ok: false, reason: 'unsafe_path' }
    return { ok: true, pkgReal }
  } catch {
    return { ok: false, reason: 'unsafe_path' }
  }
}

function resolveContainedDir(pkgReal: string, relDir: string): string | null {
  const full = join(pkgReal, ...relDir.split('/'))
  const st = lstatSync(full, { throwIfNoEntry: false })
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return null
  try {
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
  actualFiles: Map<string, { fullPath: string; fingerprint: FileFingerprint; mode: number }>,
  release: CodexTargetRelease,
): { ok: true } | { ok: false; reason: CodexVerifyFailureReason; detail: string } {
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
    if (found.fingerprint.size !== spec.size) {
      return { ok: false, reason: 'size_mismatch', detail: spec.path }
    }
    try {
      const resolved = realpathSync.native(found.fullPath)
      if (!resolved.startsWith(pkgReal + sep)) {
        return { ok: false, reason: 'unsafe_path', detail: spec.path }
      }
    } catch {
      return { ok: false, reason: 'unsafe_path', detail: spec.path }
    }
    if (spec.executable && process.platform !== 'win32') {
      try {
        accessSync(found.fullPath, fsConstants.X_OK)
      } catch {
        return { ok: false, reason: 'permission_denied', detail: spec.path }
      }
    }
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
  if (release.manifest.resourcesDir) allowedDirs.add(release.manifest.resourcesDir)

  function checkNoExtraDirs(dirPath: string, relPrefix: string): string | null {
    for (const name of readdirSync(dirPath)) {
      const fullPath = join(dirPath, name)
      const st = lstatSync(fullPath, { throwIfNoEntry: false })
      if (!st) return relPrefix ? `${relPrefix}/${name}` : name
      if (st.isDirectory()) {
        const rel = relPrefix ? `${relPrefix}/${name}` : name
        if (!allowedDirs.has(rel)) return rel
        const sub = checkNoExtraDirs(fullPath, rel)
        if (sub) return sub
      }
    }
    return null
  }
  const strayDir = checkNoExtraDirs(pkgReal, '')
  if (strayDir) {
    return { ok: false, reason: 'extra_file', detail: strayDir }
  }

  return { ok: true }
}

async function hashFileStreaming(
  filePath: string,
  expectedSize: number,
  signal?: AbortSignal,
): Promise<{ ok: true; sha256: string; fingerprint: FileFingerprint } | { ok: false; reason: CodexVerifyFailureReason }> {
  signal?.throwIfAborted()
  let handle
  try {
    handle = await open(filePath, fsConstants.O_RDONLY | NOFOLLOW)
  } catch {
    return { ok: false, reason: 'file_missing' }
  }
  try {
    const st = await handle.stat()
    if (!st.isFile() || st.nlink !== 1) return { ok: false, reason: 'unsafe_path' }
    if (st.size !== expectedSize) return { ok: false, reason: 'size_mismatch' }

    const hash = createHash('sha256')
    const chunk = Buffer.allocUnsafe(Math.min(Math.max(expectedSize, 1), HASH_CHUNK_BYTES))
    let at = 0
    while (at < expectedSize) {
      signal?.throwIfAborted()
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, expectedSize - at), at)
      if (!bytesRead) return { ok: false, reason: 'size_mismatch' }
      hash.update(chunk.subarray(0, bytesRead))
      at += bytesRead
    }
    const postStat = await handle.stat()
    if (postStat.size !== expectedSize || postStat.nlink !== 1 || postStat.ino !== st.ino) {
      return { ok: false, reason: 'fingerprint_changed' }
    }
    return {
      ok: true,
      sha256: hash.digest('hex'),
      fingerprint: {
        size: postStat.size,
        mtimeMs: postStat.mtimeMs,
        ino: postStat.ino,
        nlink: postStat.nlink,
      },
    }
  } finally {
    await handle.close().catch(() => {})
  }
}

/**
 * Full async streaming verification of an installed Codex package against the
 * compiled release catalog (exact file set + per-file SHA-256 + manifest match).
 */
export async function verifyCodexPackageFull(
  pkgDir: string,
  release: CodexTargetRelease,
  signal?: AbortSignal,
): Promise<CodexVerifyResult> {
  signal?.throwIfAborted()

  const root = resolveSafeRoot(pkgDir)
  if (!root.ok) return root
  const { pkgReal } = root

  const collected = collectExactPackageFiles(pkgReal)
  if (!collected.ok) return collected

  const invCheck = checkExactInventoryAndPermissions(pkgReal, collected.files, release)
  if (!invCheck.ok) return invCheck

  const pathDirPath = resolveContainedDir(pkgReal, release.manifest.pathDir)
  const resourcesDirPath = release.manifest.resourcesDir
    ? resolveContainedDir(pkgReal, release.manifest.resourcesDir)
    : undefined
  if (!pathDirPath || (release.manifest.resourcesDir && !resourcesDirPath)) {
    return { ok: false, reason: 'manifest_invalid', detail: 'directory' }
  }

  const manifestEntry = collected.files.get('codex-package.json')
  if (!manifestEntry || !validateManifestJson(manifestEntry.fullPath, release)) {
    return { ok: false, reason: 'manifest_invalid', detail: 'codex-package.json' }
  }

  const fingerprints = new Map<string, FileFingerprint>()
  for (const spec of release.files) {
    signal?.throwIfAborted()
    const entry = collected.files.get(spec.path)!
    const hashed = await hashFileStreaming(entry.fullPath, spec.size, signal)
    if (!hashed.ok) return { ok: false, reason: hashed.reason, detail: spec.path }
    if (hashed.sha256 !== spec.sha256) {
      return { ok: false, reason: 'hash_mismatch', detail: spec.path }
    }
    fingerprints.set(spec.path, hashed.fingerprint)
  }

  const entrypointPath = realpathSync.native(collected.files.get(release.manifest.entrypoint)!.fullPath)
  const execServerPath = realpathSync.native(collected.files.get(release.manifest.execServer)!.fullPath)

  return {
    ok: true,
    verified: {
      pkgReal,
      version: release.version,
      target: release.target,
      archiveSha256: release.archive.sha256,
      entrypointPath,
      execServerPath,
      pathDirPath,
      ...(resourcesDirPath ? { resourcesDirPath } : {}),
      fingerprints,
    },
  }
}

/**
 * Fast per-spawn integrity check: verifies no symlinked ancestors, exact file
 * set (blocking DLL planting), execute bits on Unix, and identical lstat
 * fingerprints against the in-memory verified snapshot.
 */
export function verifyCodexFingerprints(
  verified: VerifiedCodexPackage,
  release: CodexTargetRelease,
): { ok: true } | { ok: false; reason: CodexVerifyFailureReason; detail?: string } {
  const root = resolveSafeRoot(verified.pkgReal)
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
      cur.fingerprint.mtimeMs !== prev.mtimeMs ||
      cur.fingerprint.ino !== prev.ino ||
      cur.fingerprint.nlink !== 1
    ) {
      return { ok: false, reason: 'fingerprint_changed', detail: spec.path }
    }
  }

  return { ok: true }
}
