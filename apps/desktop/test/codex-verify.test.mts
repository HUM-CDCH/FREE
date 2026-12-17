import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { CODEX_TARGETS, CODEX_VERSION } from '../codex-package.mjs'
import {
  CODEX_ALLOWED_HOSTS,
  codexArchiveUrl,
  codexInstallDirName,
  codexOfferId,
  codexReleaseCatalog,
  codexRequiredFreeBytes,
  isAllowedCodexDownloadUrl,
  resolveCodexRelease,
  type CodexPlatformKey,
  type CodexTargetRelease,
} from '../src/codex-release.ts'
import { verifyCodexFingerprints, verifyCodexPackageFull } from '../src/codex-verify.ts'

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

function writeSyntheticRelease(baseDir: string): { pkgDir: string; release: CodexTargetRelease } {
  const pkgDir = join(baseDir, '0.178.0-abcdef012345')
  const isWin = process.platform === 'win32'
  const ext = isWin ? '.exe' : ''
  const target = isWin ? 'x86_64-pc-windows-msvc' : 'x86_64-unknown-linux-musl'
  const manifestObj = {
    layoutVersion: 1 as const,
    version: '0.178.0',
    target,
    variant: 'codex-app-server' as const,
    entrypoint: `bin/codex-app-server${ext}`,
    execServer: `bin/codex-exec-server${ext}`,
    pathDir: 'codex-path',
    ...(isWin ? { resourcesDir: 'codex-resources' } : {}),
  }
  const filesMap: Array<{ path: string; body: string; executable: boolean }> = [
    { path: 'codex-package.json', body: JSON.stringify(manifestObj, null, 2), executable: false },
    { path: manifestObj.entrypoint, body: 'app-server-bytes-v1', executable: true },
    { path: manifestObj.execServer, body: 'exec-server-bytes-v1', executable: true },
    { path: `codex-path/rg${ext}`, body: 'rg-bytes-v1', executable: true },
    ...(isWin ? [{ path: 'codex-resources/codex-command-runner.exe', body: 'runner-bytes-v1', executable: true }] : []),
  ]

  let expandedSize = 0
  for (const f of filesMap) {
    const full = join(pkgDir, ...f.path.split('/'))
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, f.body)
    if (!isWin) chmodSync(full, f.executable ? 0o700 : 0o600)
    expandedSize += Buffer.byteLength(f.body)
  }

  const release: CodexTargetRelease = {
    format: 'free-codex-runtime-1',
    version: '0.178.0',
    tag: 'rust-v0.178.0',
    variant: 'codex-app-server',
    platformKey: isWin ? 'win32:x64' : 'linux:x64',
    target,
    licenses: {
      codex: 'Apache-2.0',
      ripgrep: 'MIT OR Unlicense',
      ripgrepVersion: '16.0.0',
    },
    archive: {
      name: `codex-app-server-package-${target}.tar.gz`,
      size: 1024,
      sha256: 'a'.repeat(64),
      expandedSize,
    },
    manifest: {
      layoutVersion: 1,
      entrypoint: manifestObj.entrypoint,
      execServer: manifestObj.execServer,
      pathDir: manifestObj.pathDir,
      ...(isWin ? { resourcesDir: 'codex-resources' } : {}),
    },
    files: filesMap.map((f) => ({
      path: f.path,
      size: Buffer.byteLength(f.body),
      sha256: sha256(f.body),
      executable: f.executable,
    })),
  }
  return { pkgDir, release }
}

test('compiled codex-release-catalog.json covers all 6 pinned targets and matches CODEX_TARGETS SHA-256s', () => {
  assert.equal(codexReleaseCatalog.format, 'free-codex-runtime-1')
  assert.equal(codexReleaseCatalog.version, CODEX_VERSION)
  assert.equal(codexReleaseCatalog.variant, 'codex-app-server')

  const expectedKeys = Object.keys(CODEX_TARGETS) as CodexPlatformKey[]
  assert.equal(expectedKeys.length, 6)

  for (const key of expectedKeys) {
    const [platform, arch] = key.split(':')
    const release = resolveCodexRelease(platform, arch)
    assert.ok(release, `missing release for ${key}`)
    const pinned = CODEX_TARGETS[key]
    assert.equal(release.target, pinned.target)
    assert.equal(release.archive.sha256, pinned.sha256)
    assert.ok(release.archive.size > 1_000_000, `expected real archive size for ${key}`)
    assert.ok(release.archive.expandedSize > release.archive.size, `expected expanded > compressed for ${key}`)
    assert.equal(codexInstallDirName(release), `${CODEX_VERSION}-${pinned.sha256.slice(0, 12)}`)
    assert.equal(codexOfferId(release), `codex-${CODEX_VERSION}-${pinned.target}-${pinned.sha256.slice(0, 12)}`)
    assert.equal(
      codexArchiveUrl(release),
      `https://github.com/openai/codex/releases/download/rust-v${CODEX_VERSION}/codex-app-server-package-${pinned.target}.tar.gz`,
    )
    assert.ok(codexRequiredFreeBytes(release, 0) > release.archive.size + release.archive.expandedSize)
  }

  assert.equal(resolveCodexRelease('freebsd', 'x64'), null)
})

test('isAllowedCodexDownloadUrl enforces strict official GitHub Releases HTTPS allowlist without wildcards', () => {
  assert.deepEqual(
    [...CODEX_ALLOWED_HOSTS].sort(),
    ['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'],
  )

  assert.equal(
    isAllowedCodexDownloadUrl(
      new URL('https://github.com/openai/codex/releases/download/rust-v0.178.0/codex-app-server-package-x86_64-pc-windows-msvc.tar.gz'),
      true,
    ),
    true,
  )
  assert.equal(
    isAllowedCodexDownloadUrl(new URL('https://release-assets.githubusercontent.com/github-production-release-asset/1?sig=abc'), false),
    true,
  )
  assert.equal(
    isAllowedCodexDownloadUrl(new URL('https://objects.githubusercontent.com/github-production-release-asset-2e65be/1?sig=abc'), false),
    true,
  )

  for (const [raw, initial] of [
    ['https://release-assets.githubusercontent.com/asset.tar.gz', true],
    ['https://github.com/other/repo/releases/download/v1/a.tar.gz', true],
    ['https://github.com/openai/codex/releases/download/rust-v0.178.0/a.tar.gz', false],
    ['http://github.com/openai/codex/releases/download/rust-v0.178.0/a.tar.gz', true],
    ['https://github.com:443/openai/codex/releases/download/rust-v0.178.0/a.tar.gz', true],
    ['https://github.com:8443/openai/codex/releases/download/rust-v0.178.0/a.tar.gz', true],
    ['https://user@github.com/openai/codex/releases/download/rust-v0.178.0/a.tar.gz', true],
    ['https://github.com/openai/codex/releases/download/rust-v0.178.0/a.tar.gz#frag', true],
    ['https://raw.githubusercontent.com/openai/codex/main/a.tar.gz', false],
    ['https://evil.githubusercontent.com/asset.tar.gz', false],
    ['https://github.com.evil.test/asset.tar.gz', false],
  ] as const) {
    assert.equal(isAllowedCodexDownloadUrl(raw, initial), false, `expected rejection for ${raw}`)
  }
  assert.equal(
    isAllowedCodexDownloadUrl(new URL('https://github.com:8443/openai/codex/releases/download/rust-v0.178.0/a.tar.gz'), true),
    false,
  )
})

test('verifyCodexPackageFull and verifyCodexFingerprints enforce compiled inventory, block DLL planting, and detect tamper', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'free-codex-verify-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))

  const { pkgDir, release } = writeSyntheticRelease(dir)

  // 1. Missing directory reports missing
  const missingRes = await verifyCodexPackageFull(join(dir, 'absent'), release)
  assert.equal(missingRes.ok, false)
  if (!missingRes.ok) assert.equal(missingRes.reason, 'missing')

  // 2. Clean package verifies fully and passes fast fingerprint check
  const full = await verifyCodexPackageFull(pkgDir, release)
  assert.equal(full.ok, true)
  if (!full.ok) return
  assert.equal(full.verified.version, '0.178.0')
  assert.equal(full.verified.fingerprints.size, release.files.length)
  assert.deepEqual(verifyCodexFingerprints(full.verified, release), { ok: true })

  // 3. Planting an extra DLL in bin/ fails BOTH full verify and fast fingerprint check
  const planted = join(pkgDir, 'bin', 'planted.dll')
  writeFileSync(planted, 'malicious-dll')
  const fpExtra = verifyCodexFingerprints(full.verified, release)
  assert.equal(fpExtra.ok, false)
  if (!fpExtra.ok) assert.equal(fpExtra.reason, 'extra_file')
  const fullExtra = await verifyCodexPackageFull(pkgDir, release)
  assert.equal(fullExtra.ok, false)
  if (!fullExtra.ok) assert.equal(fullExtra.reason, 'extra_file')
  rmSync(planted)
  assert.deepEqual(verifyCodexFingerprints(full.verified, release), { ok: true })

  // 4. Stray extra empty directory also fails exact inventory check
  const strayDir = join(pkgDir, 'unexpected-dir')
  mkdirSync(strayDir)
  const fpStray = verifyCodexFingerprints(full.verified, release)
  assert.equal(fpStray.ok, false)
  if (!fpStray.ok) assert.equal(fpStray.reason, 'extra_file')
  rmSync(strayDir, { recursive: true })

  // 5. Same-size content tamper + simultaneous manifest rewrite STILL fails against compiled catalog
  const entrypointFull = join(pkgDir, ...release.manifest.entrypoint.split('/'))
  const manifestFull = join(pkgDir, 'codex-package.json')
  const originalManifest = JSON.stringify(
    {
      layoutVersion: 1,
      version: release.version,
      target: release.target,
      variant: release.variant,
      entrypoint: release.manifest.entrypoint,
      execServer: release.manifest.execServer,
      pathDir: release.manifest.pathDir,
      ...(release.manifest.resourcesDir ? { resourcesDir: release.manifest.resourcesDir } : {}),
    },
    null,
    2,
  )
  const originalBin = 'app-server-bytes-v1'
  const tamperedBin = 'APP-SERVER-BYTES-V1' // identical byte length!
  assert.equal(originalBin.length, tamperedBin.length)
  writeFileSync(entrypointFull, tamperedBin)
  // Also rewrite manifest with same length (whitespace tweak) to prove local manifest is not trust root
  const tweakedManifest = originalManifest.replace('"layoutVersion": 1', '"layoutVersion": 1')
  writeFileSync(manifestFull, tweakedManifest)
  // Even touching mtime forward triggers fingerprint_changed, and full verify catches hash_mismatch!
  const nowPlus = new Date(Date.now() + 5000)
  utimesSync(entrypointFull, nowPlus, nowPlus)
  const fpTamper = verifyCodexFingerprints(full.verified, release)
  assert.equal(fpTamper.ok, false)
  if (!fpTamper.ok) assert.equal(fpTamper.reason, 'fingerprint_changed')

  const fullTamper = await verifyCodexPackageFull(pkgDir, release)
  assert.equal(fullTamper.ok, false)
  if (!fullTamper.ok) assert.equal(fullTamper.reason, 'hash_mismatch')

  // Restore original bytes
  writeFileSync(entrypointFull, originalBin)
  writeFileSync(manifestFull, originalManifest)
  if (process.platform !== 'win32') chmodSync(entrypointFull, 0o700)
  const restored = await verifyCodexPackageFull(pkgDir, release)
  assert.equal(restored.ok, true)

  // 5b. Empty declared resourcesDir (like macOS): deleting it is caught by BOTH full and fast fingerprint verify
  const emptyResBase = join(dir, 'macos-empty-res')
  const emptyResPkg = join(emptyResBase, '0.178.0-112233445566')
  const macManifest = JSON.stringify({
    layoutVersion: 1,
    version: '0.178.0',
    target: 'aarch64-apple-darwin',
    variant: 'codex-app-server',
    entrypoint: 'bin/codex-app-server',
    execServer: 'bin/codex-exec-server',
    pathDir: 'codex-path',
    resourcesDir: 'codex-resources',
  })
  const macFiles = [
    { path: 'codex-package.json', body: macManifest, executable: false },
    { path: 'bin/codex-app-server', body: 'mac-server', executable: true },
    { path: 'bin/codex-exec-server', body: 'mac-exec', executable: true },
    { path: 'codex-path/rg', body: 'mac-rg', executable: true },
  ]
  for (const f of macFiles) {
    const out = join(emptyResPkg, ...f.path.split('/'))
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, f.body)
    if (process.platform !== 'win32') chmodSync(out, f.executable ? 0o700 : 0o600)
  }
  mkdirSync(join(emptyResPkg, 'codex-resources'), { recursive: true })
  const macRelease: CodexTargetRelease = {
    format: 'free-codex-runtime-1',
    version: '0.178.0',
    tag: 'rust-v0.178.0',
    variant: 'codex-app-server',
    platformKey: 'darwin:arm64',
    target: 'aarch64-apple-darwin',
    licenses: { codex: 'Apache-2.0', ripgrep: 'MIT OR Unlicense', ripgrepVersion: '16.0.0' },
    archive: {
      name: 'codex-app-server-package-aarch64-apple-darwin.tar.gz',
      size: 512,
      sha256: 'b'.repeat(64),
      expandedSize: macFiles.reduce((s, f) => s + Buffer.byteLength(f.body), 0),
    },
    manifest: {
      layoutVersion: 1,
      entrypoint: 'bin/codex-app-server',
      execServer: 'bin/codex-exec-server',
      pathDir: 'codex-path',
      resourcesDir: 'codex-resources',
    },
    files: macFiles.map((f) => ({
      path: f.path,
      size: Buffer.byteLength(f.body),
      sha256: sha256(f.body),
      executable: f.executable,
    })),
  }
  const macFull = await verifyCodexPackageFull(emptyResPkg, macRelease, undefined, emptyResBase)
  assert.equal(macFull.ok, true)
  if (macFull.ok) {
    assert.deepEqual(verifyCodexFingerprints(macFull.verified, macRelease, emptyResBase), { ok: true })
    rmSync(join(emptyResPkg, 'codex-resources'), { recursive: true })
    const afterDelete = verifyCodexFingerprints(macFull.verified, macRelease, emptyResBase)
    assert.equal(afterDelete.ok, false)
    if (!afterDelete.ok) assert.equal(afterDelete.reason, 'manifest_invalid')
  }

  // 6. Symlinked package root is rejected
  const linked = join(dir, 'linked-codex')
  let linkedCreated = false
  try {
    symlinkSync(pkgDir, linked, process.platform === 'win32' ? 'junction' : 'dir')
    linkedCreated = true
  } catch {
    // Unprivileged Windows sandbox may forbid creating links.
  }
  if (linkedCreated) {
    const linkRes = await verifyCodexPackageFull(linked, release)
    assert.equal(linkRes.ok, false)
    if (!linkRes.ok) assert.equal(linkRes.reason, 'unsafe_path')
  }

  // 7. Deleting a required file reports file_missing
  rmSync(entrypointFull)
  const missingFileRes = await verifyCodexPackageFull(pkgDir, release)
  assert.equal(missingFileRes.ok, false)
  if (!missingFileRes.ok) assert.equal(missingFileRes.reason, 'file_missing')
})
