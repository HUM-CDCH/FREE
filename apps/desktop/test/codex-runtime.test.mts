import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { gzipSync } from 'node:zlib'
import {
  CodexRuntimeManager,
  type CodexRuntimeSnapshot,
} from '../src/codex-runtime.ts'
import { codexInstallDirName, codexOfferId, type CodexTargetRelease } from '../src/codex-release.ts'
import { Connections } from '../src/connections.ts'
import { Engine } from '../src/engine.ts'
import { Library } from '../src/library.ts'
import { probe } from '../src/probe.ts'
import { Queue } from '../src/queue.ts'
import { Reviews } from '../src/reviews.ts'
import { complete, createCodexAuthController } from '../src/transport.ts'
import { Workspace } from '../src/workspace.ts'

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

function tarHeader(name: string, size: number, typeflag = '0', mode = 0o644) {
  const hdr = Buffer.alloc(512, 0)
  hdr.write(name, 0, Math.min(Buffer.byteLength(name), 100), 'utf8')
  hdr.write(mode.toString(8).padStart(7, '0') + '\0', 100, 8, 'ascii')
  hdr.write('0000000\0', 108, 8, 'ascii')
  hdr.write('0000000\0', 116, 8, 'ascii')
  hdr.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
  hdr.write('00000000000\0', 136, 12, 'ascii')
  hdr.fill(0x20, 148, 156)
  hdr[156] = typeflag.charCodeAt(0)
  hdr.write('ustar\0', 257, 6, 'ascii')
  hdr.write('00', 263, 2, 'ascii')
  let sum = 0
  for (let i = 0; i < 512; i++) sum += hdr[i]
  hdr.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
  return hdr
}

function buildSyntheticCodexBundle(version = '0.178.0'): { gz: Buffer; release: CodexTargetRelease } {
  const isWin = process.platform === 'win32'
  const ext = isWin ? '.exe' : ''
  const target = isWin ? 'x86_64-pc-windows-msvc' : 'x86_64-unknown-linux-musl'
  const manifestObj = {
    layoutVersion: 1 as const,
    version,
    target,
    variant: 'codex-app-server' as const,
    entrypoint: `bin/codex-app-server${ext}`,
    execServer: `bin/codex-exec-server${ext}`,
    pathDir: 'codex-path',
    ...(isWin ? { resourcesDir: 'codex-resources' } : {}),
  }
  const files = [
    { path: 'codex-package.json', data: JSON.stringify(manifestObj, null, 2), executable: false },
    { path: manifestObj.entrypoint, data: `codex-server-${version}-payload`.repeat(40), executable: true },
    { path: manifestObj.execServer, data: `codex-exec-${version}-payload`.repeat(20), executable: true },
    { path: `codex-path/rg${ext}`, data: `rg-${version}-payload`.repeat(10), executable: true },
    ...(isWin ? [{ path: 'codex-resources/codex-command-runner.exe', data: `runner-${version}`.repeat(5), executable: true }] : []),
  ]

  const chunks: Buffer[] = []
  let expandedSize = 0
  for (const f of files) {
    const buf = Buffer.from(f.data, 'utf8')
    expandedSize += buf.length
    chunks.push(tarHeader(f.path, buf.length, '0', f.executable ? 0o755 : 0o644))
    chunks.push(buf)
    const rem = buf.length % 512
    if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0))
  }
  chunks.push(Buffer.alloc(1024, 0))
  const gz = gzipSync(Buffer.concat(chunks))

  const release: CodexTargetRelease = {
    format: 'free-codex-runtime-1',
    version,
    tag: `rust-v${version}`,
    variant: 'codex-app-server',
    platformKey: isWin ? 'win32:x64' : 'linux:x64',
    target,
    licenses: { codex: 'Apache-2.0', ripgrep: 'MIT OR Unlicense', ripgrepVersion: '16.0.0' },
    archive: {
      name: `codex-app-server-package-${target}.tar.gz`,
      size: gz.length,
      sha256: sha256(gz),
      expandedSize,
    },
    manifest: {
      layoutVersion: 1,
      entrypoint: manifestObj.entrypoint,
      execServer: manifestObj.execServer,
      pathDir: manifestObj.pathDir,
      ...(isWin ? { resourcesDir: 'codex-resources' } : {}),
    },
    files: files.map((f) => ({
      path: f.path,
      size: Buffer.byteLength(f.data),
      sha256: sha256(f.data),
      executable: f.executable,
    })),
  }
  return { gz, release }
}

function makeByteStream(bytes: Uint8Array, chunkSize = 128): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunkSize) {
        controller.enqueue(bytes.subarray(i, Math.min(bytes.length, i + chunkSize)))
      }
      controller.close()
    },
  })
}

async function waitDone(mgr: CodexRuntimeManager): Promise<CodexRuntimeSnapshot> {
  await mgr.finish()
  return mgr.snapshot()
}

test('CodexRuntimeManager downloads via GitHub->CDN redirect, resumes via Range 206, verifies, publishes atomically, and cleans archive', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'free-codex-rt-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  const runtimeRoot = join(dir, 'codex')
  const { gz, release } = buildSyntheticCodexBundle('0.178.0')

  const seenUrls: string[] = []
  let failAtFirstBody = true
  const splitAt = Math.floor(gz.length / 2)

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    seenUrls.push(url)
    const range = new Headers(init?.headers).get('range')

    if (url.startsWith('https://github.com/openai/codex/releases/download/')) {
      return new Response(null, {
        status: 302,
        headers: { location: `https://objects.githubusercontent.com/github-production-release-asset/1?sig=${seenUrls.length}` },
      })
    }
    assert.ok(url.startsWith('https://objects.githubusercontent.com/'))

    if (failAtFirstBody) {
      failAtFirstBody = false
      // Return partial first half then drop connection mid-body to test .part resume!
      let sentFirst = false
      const partialStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sentFirst) {
            sentFirst = true
            controller.enqueue(gz.subarray(0, splitAt))
            return
          }
          controller.error(new Error('network_drop'))
        },
      })
      return new Response(partialStream, {
        status: 200,
        headers: { 'content-length': String(gz.length) },
      })
    }

    assert.equal(range, `bytes=${splitAt}-`)
    const tail = gz.subarray(splitAt)
    return new Response(makeByteStream(tail, 64), {
      status: 206,
      headers: {
        'content-range': `bytes ${splitAt}-${gz.length - 1}/${gz.length}`,
        'content-length': String(tail.length),
      },
    })
  }

  const mgr = new CodexRuntimeManager({
    runtimeRoot,
    release,
    required: true,
    send: mockFetch,
    statfsImpl: async () => ({ bavail: 10_000_000, bsize: 4096 }),
  })

  assert.equal(mgr.snapshot().state, 'not_installed')
  assert.throws(() => mgr.install({ offerId: 'wrong-offer', confirmed: true }), /codex_offer_changed/)
  assert.throws(() => mgr.install({ offerId: codexOfferId(release), confirmed: false }), /invalid_request/)

  // First attempt fails mid-stream and leaves resumable .part
  mgr.install({ offerId: codexOfferId(release), confirmed: true })
  const afterDrop = await waitDone(mgr)
  assert.equal(afterDrop.state, 'error')
  assert.equal(afterDrop.errorCode, 'codex_download_failed')
  assert.equal(afterDrop.partialBytes, splitAt)

  // Second attempt restarts from canonical GitHub URL, gets fresh signed CDN URL, resumes via Range 206, extracts, verifies & publishes!
  mgr.install({ offerId: codexOfferId(release), confirmed: true })
  const ready = await waitDone(mgr)
  assert.equal(ready.state, 'ready')
  assert.equal(ready.installedVersion, '0.178.0')
  assert.equal(ready.partialBytes, 0)
  // Snapshot must never leak local filesystem paths or signed CDN URLs
  assert.equal(JSON.stringify(ready).includes(runtimeRoot), false)
  assert.equal(JSON.stringify(ready).includes('objects.githubusercontent.com'), false)
  // Both attempts went through canonical GitHub URL first
  assert.equal(seenUrls.filter((u) => u.startsWith('https://github.com/')).length, 2)

  // Compressed archive was removed after atomic publish
  assert.equal(existsSync(join(runtimeRoot, 'downloads', `${release.archive.sha256.slice(0, 12)}.tar.gz`)), false)
  assert.equal(existsSync(join(runtimeRoot, codexInstallDirName(release), 'codex-package.json')), true)

  // Acquire executable lease & fast fingerprint verification
  const acq = await mgr.acquireExecutable()
  assert.equal(acq.ok, true)
  if (acq.ok) {
    assert.equal(mgr.isInUse(), true)
    // Remove must fail while spawn lease is held
    await assert.rejects(() => mgr.remove({ confirmed: true }), /codex_runtime_busy/)
    acq.lease.release()
    assert.equal(mgr.isInUse(), false)
  }

  // Manual verify succeeds
  assert.deepEqual(await mgr.verify(), { valid: true, state: 'ready' })
})

test('CodexRuntimeManager rejects disallowed redirects, bad SHA-256, disk full, and detects corruption & upgrade', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'free-codex-err-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  const runtimeRoot = join(dir, 'codex')
  const { gz, release } = buildSyntheticCodexBundle('0.178.0')

  // 1. Disallowed redirect host
  const evilRedirectMgr = new CodexRuntimeManager({
    runtimeRoot,
    release,
    required: true,
    send: async () => new Response(null, { status: 302, headers: { location: 'https://evil.githubusercontent.com/x.tar.gz' } }),
    statfsImpl: async () => ({ bavail: 10_000_000, bsize: 4096 }),
  })
  evilRedirectMgr.install({ offerId: codexOfferId(release), confirmed: true })
  const evilSnap = await waitDone(evilRedirectMgr)
  assert.equal(evilSnap.state, 'error')
  assert.equal(evilSnap.errorCode, 'codex_source_rejected')

  // 2. Disk full preflight fails before any HTTP request
  let fetchCalled = false
  const fullMgr = new CodexRuntimeManager({
    runtimeRoot,
    release,
    required: true,
    send: async () => {
      fetchCalled = true
      return new Response(null, { status: 500 })
    },
    statfsImpl: async () => ({ bavail: 1, bsize: 4096 }),
  })
  fullMgr.install({ offerId: codexOfferId(release), confirmed: true })
  const fullSnap = await waitDone(fullMgr)
  assert.equal(fetchCalled, false)
  assert.equal(fullSnap.errorCode, 'codex_disk_full')

  // 3. Corrupted download bytes fail SHA-256 and truncate .part
  const badBytes = Buffer.from(gz)
  badBytes[badBytes.length - 1] ^= 0xff
  const badShaMgr = new CodexRuntimeManager({
    runtimeRoot,
    release,
    required: true,
    send: async (input) => {
      const u = String(input)
      if (u.startsWith('https://github.com/')) {
        return new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/a' } })
      }
      return new Response(makeByteStream(badBytes), { status: 200, headers: { 'content-length': String(badBytes.length) } })
    },
    statfsImpl: async () => ({ bavail: 10_000_000, bsize: 4096 }),
  })
  badShaMgr.install({ offerId: codexOfferId(release), confirmed: true })
  const badShaSnap = await waitDone(badShaMgr)
  assert.equal(badShaSnap.errorCode, 'codex_integrity_failed')
  assert.equal(badShaSnap.partialBytes, 0)

  // 4. Old version triggers update_required, never falls back to PATH even with devFallback: true, and is cleaned after update!
  const oldDir = join(runtimeRoot, '0.170.0-000000000000')
  mkdirSync(oldDir, { recursive: true })
  writeFileSync(join(oldDir, 'old.txt'), 'old')
  const upgradeMgr = new CodexRuntimeManager({
    runtimeRoot,
    release,
    required: false,
    devFallback: true,
    send: async (input) => {
      const u = String(input)
      if (u.startsWith('https://github.com/')) {
        return new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/ok' } })
      }
      return new Response(makeByteStream(gz), { status: 200, headers: { 'content-length': String(gz.length) } })
    },
    statfsImpl: async () => ({ bavail: 10_000_000, bsize: 4096 }),
  })
  await upgradeMgr.startupInspect()
  assert.equal(upgradeMgr.snapshot().state, 'update_required')
  assert.equal(upgradeMgr.snapshot().installedVersion, '0.170.0')
  // Must NOT fall back to PATH when update_required!
  assert.deepEqual(await upgradeMgr.acquireExecutable(), { ok: false, code: 'codex_update_required' })

  // Install new version -> publishes and cleans up old 0.170.0 directory!
  upgradeMgr.install({ offerId: codexOfferId(release), confirmed: true })
  const updated = await waitDone(upgradeMgr)
  assert.equal(updated.state, 'ready')
  assert.equal(existsSync(oldDir), false)

  // 5. Plant extra DLL -> verify() and acquireExecutable() detect corruption and refuse devFallback!
  const planted = join(runtimeRoot, codexInstallDirName(release), 'bin', 'evil.dll')
  writeFileSync(planted, 'bad')
  assert.deepEqual(await upgradeMgr.verify(), { valid: false, state: 'corrupted', errorCode: 'codex_corrupted' })
  assert.deepEqual(await upgradeMgr.acquireExecutable(), { ok: false, code: 'codex_corrupted' })

  // Re-installing repairs cleanly over corrupted install!
  upgradeMgr.install({ offerId: codexOfferId(release), confirmed: true })
  const repaired = await waitDone(upgradeMgr)
  assert.equal(repaired.state, 'ready')
  assert.equal(existsSync(planted), false)

  // 6. Remove cleans managed dirs and leaves unrelated files untouched
  const unrelated = join(runtimeRoot, 'keep-note.txt')
  writeFileSync(unrelated, 'keep')
  const removed = await upgradeMgr.remove({ confirmed: true })
  assert.deepEqual(removed, { removed: true })
  assert.equal(upgradeMgr.snapshot().state, 'not_installed')
  assert.equal(readFileSync(unrelated, 'utf8'), 'keep')

  // When genuinely not_installed and devFallback: true (debug), fallback returns ['codex']
  const fb = await upgradeMgr.acquireExecutable()
  assert.equal(fb.ok, true)
  if (fb.ok) {
    assert.deepEqual(fb.lease.executable, { command: ['codex'], direct: false })
    fb.lease.release()
  }
})

test('Workspace exposes 4 Codex runtime IPCs, enforces in-use blocking, and injects bound complete into probe/assistant', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'free-codex-ws-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))

  const { gz, release } = buildSyntheticCodexBundle('0.178.0')
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const q = new Queue(db)
  const library = new Library(q, dir, async () => {
    throw Error('unused')
  })
  const connections = new Connections(q, dir)
  const engine = new Engine(q, library, async () => {
    throw Error('unused')
  })

  let fakeLoginActive = false
  const runtimeRoot = join(dir, 'codex-rt')
  const codexRuntime = new CodexRuntimeManager({
    runtimeRoot,
    release,
    required: true,
    hasActiveLogin: () => fakeLoginActive,
    send: async (input) => {
      const u = String(input)
      if (u.startsWith('https://github.com/')) {
        return new Response(null, { status: 302, headers: { location: 'https://objects.githubusercontent.com/ws' } })
      }
      return new Response(makeByteStream(gz), { status: 200, headers: { 'content-length': String(gz.length) } })
    },
    statfsImpl: async () => ({ bavail: 10_000_000, bsize: 4096 }),
  })

  const boundComplete: typeof complete = (cfg, req, sig) =>
    complete(cfg, req, sig, (s) => codexRuntime.acquireExecutable(s))

  const fakeAuth = createCodexAuthController(() => codexRuntime.acquireExecutable())
  const authProxy = {
    ...fakeAuth,
    hasActiveLogin: () => fakeLoginActive,
  }

  const ws = new Workspace(
    q,
    library,
    connections,
    engine,
    new Reviews(q),
    (cfg) => probe(cfg, undefined, boundComplete),
    async () => new Uint8Array(),
    async () => ({ ready: true }),
    undefined,
    undefined,
    undefined,
    authProxy,
    codexRuntime,
    boundComplete,
  )

  const initial = (await ws.call('state', {})) as { codexRuntime: CodexRuntimeSnapshot }
  assert.equal(initial.codexRuntime.state, 'not_installed')

  // Probe and schemaChat on codex-cli fail closed with codex_not_installed (no PATH fallback!)
  await assert.rejects(
    () =>
      probe(
        { providerId: 'codex-cli', id: 'gpt-5', baseUrl: 'codex://local', contextTokens: 32768, maxTokens: 4096 },
        undefined,
        boundComplete,
      ),
    /codex_not_installed/,
  )
  const proj = (await ws.call('createProject', { name: 'Codex Chat' })) as { id: string }
  const codexTarget = (await ws.call('addConnection', { provider: 'codex-cli', model: 'gpt-5' })) as { id: string }
  await ws.call('assign', { extract: codexTarget.id, chat: codexTarget.id })
  await assert.rejects(
    () =>
      ws.call('schemaChat', {
        projectId: proj.id,
        message: 'What fields should I extract?',
        history: [],
        operationId: randomUUID(),
      }),
    /codex_not_installed/,
  )

  // Install via IPC
  await ws.call('codexRuntimeInstall', { offerId: codexOfferId(release), confirmed: true })
  await codexRuntime.finish()
  const afterInstall = (await ws.call('state', {})) as { codexRuntime: CodexRuntimeSnapshot }
  assert.equal(afterInstall.codexRuntime.state, 'ready')

  // Verify via IPC
  const verified = await ws.call('codexRuntimeVerify', {})
  assert.deepEqual(verified, { valid: true, state: 'ready' })

  // Remove blocked while OAuth login active
  fakeLoginActive = true
  await assert.rejects(() => ws.call('codexRuntimeRemove', { confirmed: true }), /codex_runtime_busy/)
  fakeLoginActive = false

  // Remove succeeds once idle
  assert.deepEqual(await ws.call('codexRuntimeRemove', { confirmed: true }), { removed: true })
  const afterRemove = (await ws.call('state', {})) as { codexRuntime: CodexRuntimeSnapshot }
  assert.equal(afterRemove.codexRuntime.state, 'not_installed')

  // Cancel when idle returns { cancelled: false }
  assert.deepEqual(await ws.call('codexRuntimeCancel', {}), { cancelled: false })
  await ws.call('drain', {})
})

test('CodexRuntimeManager header timeout does not kill active body transfer, stall timeout fires, semver sorts numerically, and bavail=0 reports codex_disk_full', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'free-codex-reg-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  const runtimeRoot = join(dir, 'codex')
  const { gz, release } = buildSyntheticCodexBundle('0.178.0')

  // 1. Semver sorting: 0.170.0 must be reported over 0.99.0
  mkdirSync(join(runtimeRoot, '0.99.0-aaaaaaaaaaaa'), { recursive: true })
  mkdirSync(join(runtimeRoot, '0.170.0-bbbbbbbbbbbb'), { recursive: true })
  const semverMgr = new CodexRuntimeManager({ runtimeRoot, release, required: true })
  assert.equal(semverMgr.snapshot().state, 'update_required')
  assert.equal(semverMgr.snapshot().installedVersion, '0.170.0')

  // 2. bavail=0 triggers codex_disk_full before network
  const zeroDiskMgr = new CodexRuntimeManager({
    runtimeRoot,
    release,
    required: true,
    statfsImpl: async () => ({ bavail: 0, bsize: 4096 }),
    send: async () => { throw Error('should_not_fetch') },
  })
  zeroDiskMgr.install({ offerId: codexOfferId(release), confirmed: true })
  assert.equal((await waitDone(zeroDiskMgr)).errorCode, 'codex_disk_full')

  // 3. Header timeout (40ms) must NOT abort a slow body stream (>90ms) that keeps making progress;
  // also verify acquireExecutable() during install never corrupts state='downloading'
  const slowMgr = new CodexRuntimeManager({
    runtimeRoot: join(dir, 'slow-rt'),
    release,
    required: true,
    headerTimeoutMs: 40,
    stallTimeoutMs: 500,
    statfsImpl: async () => ({ bavail: 10_000_000, bsize: 4096 }),
    send: async (input, init) => {
      const u = String(input)
      if (u.startsWith('https://github.com/')) {
        return new Response(null, { status: 302, headers: { location: 'https://objects.githubusercontent.com/slow' } })
      }
      let offset = 0
      const step = Math.max(1, Math.ceil(gz.length / 4))
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (init?.signal?.aborted) {
            controller.error(Error('aborted_by_header_signal'))
            return
          }
          await new Promise((r) => setTimeout(r, 25))
          if (init?.signal?.aborted) {
            controller.error(Error('aborted_by_header_signal'))
            return
          }
          if (offset >= gz.length) {
            controller.close()
            return
          }
          controller.enqueue(gz.subarray(offset, Math.min(gz.length, offset + step)))
          offset += step
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-length': String(gz.length) } })
    },
  })
  slowMgr.install({ offerId: codexOfferId(release), confirmed: true })
  const duringInstall = await slowMgr.acquireExecutable()
  assert.deepEqual(duringInstall, { ok: false, code: 'provider_unavailable' })
  assert.equal(slowMgr.snapshot().state, 'downloading')
  const slowDone = await waitDone(slowMgr)
  assert.equal(slowDone.state, 'ready')

  // 4. Stall timeout fires codex_download_timeout when body stalls
  const stallMgr = new CodexRuntimeManager({
    runtimeRoot: join(dir, 'stall-rt'),
    release,
    required: true,
    headerTimeoutMs: 500,
    stallTimeoutMs: 45,
    statfsImpl: async () => ({ bavail: 10_000_000, bsize: 4096 }),
    send: async (input) => {
      const u = String(input)
      if (u.startsWith('https://github.com/')) {
        return new Response(null, { status: 302, headers: { location: 'https://objects.githubusercontent.com/stall' } })
      }
      const stalledStream = new ReadableStream<Uint8Array>({
        pull() {
          return new Promise(() => {})
        },
      })
      return new Response(stalledStream, { status: 200, headers: { 'content-length': String(gz.length) } })
    },
  })
  stallMgr.install({ offerId: codexOfferId(release), confirmed: true })
  const stallSnap = await waitDone(stallMgr)
  assert.equal(stallSnap.state, 'error')
  assert.equal(stallSnap.errorCode, 'codex_download_timeout')
})
