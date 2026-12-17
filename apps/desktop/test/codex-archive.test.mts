import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { gzipSync } from 'node:zlib'
import {
  extractCodexTarGzStream,
  inspectTarGzStream,
  type CodexArchiveCatalog,
} from '../src/codex-archive.ts'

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

function buildTarBuffer(
  entries: Array<{ name: string; type?: string; mode?: number; data?: Buffer | string }>,
  trailer: Buffer = Buffer.alloc(1024, 0),
) {
  const chunks: Buffer[] = []
  for (const entry of entries) {
    const data =
      entry.data == null ? Buffer.alloc(0) : Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8')
    chunks.push(tarHeader(entry.name, data.length, entry.type ?? '0', entry.mode ?? 0o644))
    if (data.length > 0) {
      chunks.push(data)
      const rem = data.length % 512
      if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0))
    }
  }
  chunks.push(trailer)
  return Buffer.concat(chunks)
}

function buildTarGz(
  entries: Array<{ name: string; type?: string; mode?: number; data?: Buffer | string }>,
  trailer?: Buffer,
) {
  return gzipSync(buildTarBuffer(entries, trailer))
}

function paxRecord(key: string, value: string) {
  const body = ` ${key}=${value}\n`
  let len = Buffer.byteLength(body) + 1
  while (String(len).length + Buffer.byteLength(body) !== len) {
    len = String(len).length + Buffer.byteLength(body)
  }
  return Buffer.from(`${len}${body}`, 'utf8')
}

function makeSyntheticCatalog(
  gz: Buffer,
  files: Array<{ path: string; data: Buffer | string; executable: boolean }>,
): CodexArchiveCatalog {
  let expandedSize = 0
  const specs = files.map((f) => {
    const buf = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, 'utf8')
    expandedSize += buf.length
    return {
      path: f.path,
      size: buf.length,
      sha256: sha256(buf),
      executable: f.executable,
    }
  })
  return {
    archive: {
      size: gz.length,
      sha256: sha256(gz),
      expandedSize,
    },
    files: specs,
  }
}

test('inspectTarGzStream streams entries, captures manifest text, and computes exact archive and per-file hashes', async () => {
  const manifestText = JSON.stringify({ layoutVersion: 1, version: '0.178.0' })
  const serverBytes = Buffer.from('codex-app-server-payload-bytes')
  const gz = buildTarGz([
    { name: '././@PaxHeader', type: 'x', data: paxRecord('mtime', '1700000000') },
    { name: 'codex-package.json', mode: 0o644, data: manifestText },
    { name: 'bin/', type: '5', mode: 0o755 },
    { name: 'bin/codex-app-server', mode: 0o755, data: serverBytes },
  ])

  const result = await inspectTarGzStream(gz, {
    expectedArchiveSha256: sha256(gz),
    expectedArchiveSize: gz.length,
    capturePaths: ['codex-package.json'],
  })

  assert.equal(result.archiveSize, gz.length)
  assert.equal(result.archiveSha256, sha256(gz))
  assert.equal(result.expandedSize, Buffer.byteLength(manifestText) + serverBytes.length)
  assert.equal(result.entries.length, 3)

  const manifestEntry = result.entries.find((e) => e.type === 'file' && e.path === 'codex-package.json')
  assert.ok(manifestEntry && manifestEntry.type === 'file')
  assert.equal(manifestEntry.text, manifestText)
  assert.equal(manifestEntry.executable, false)
  assert.equal(manifestEntry.sha256, sha256(manifestText))

  const binEntry = result.entries.find((e) => e.type === 'file' && e.path === 'bin/codex-app-server')
  assert.ok(binEntry && binEntry.type === 'file')
  assert.equal(binEntry.executable, true)
  assert.equal(binEntry.sha256, sha256(serverBytes))
})

test('inspectTarGzStream rejects hostile tar entries, traversal, links, collisions, trailing data, and decompression bombs', async () => {
  const hostileCases: Array<{ label: string; gz: Buffer }> = [
    { label: 'parent traversal', gz: buildTarGz([{ name: '../escape', data: 'x' }]) },
    { label: 'nested traversal', gz: buildTarGz([{ name: 'bin/../escape', data: 'x' }]) },
    { label: 'absolute path', gz: buildTarGz([{ name: '/etc/passwd', data: 'x' }]) },
    { label: 'backslash', gz: buildTarGz([{ name: 'bin\\app', data: 'x' }]) },
    { label: 'drive letter colon', gz: buildTarGz([{ name: 'C:app.exe', data: 'x' }]) },
    { label: 'control char', gz: buildTarGz([{ name: 'bin/bad\x01name', data: 'x' }]) },
    { label: 'reserved windows name', gz: buildTarGz([{ name: 'codex-path/CON.exe', data: 'x' }]) },
    { label: 'excessive depth', gz: buildTarGz([{ name: 'a/b/c/d/e/f/g/h/i/j/k/l/m', data: 'x' }]) },
    { label: 'symlink', gz: buildTarGz([{ name: 'bin/link', type: '2', data: '' }]) },
    { label: 'hardlink', gz: buildTarGz([{ name: 'bin/hard', type: '1', data: '' }]) },
    { label: 'fifo', gz: buildTarGz([{ name: 'bin/pipe', type: '6', data: '' }]) },
    { label: 'char device', gz: buildTarGz([{ name: 'bin/dev', type: '3', data: '' }]) },
    {
      label: 'duplicate path',
      gz: buildTarGz([
        { name: 'codex-package.json', data: '{}' },
        { name: 'codex-package.json', data: '{}' },
      ]),
    },
    {
      label: 'case-colliding duplicate',
      gz: buildTarGz([
        { name: 'bin/codex.exe', data: 'a' },
        { name: 'bin/CODEX.EXE', data: 'b' },
      ]),
    },
    {
      label: 'file before dir conflict',
      gz: buildTarGz([
        { name: 'Bin', data: 'file' },
        { name: 'bin/sub.txt', data: 'sub' },
      ]),
    },
    {
      label: 'dir before file conflict',
      gz: buildTarGz([
        { name: 'bin/', type: '5' },
        { name: 'BIN', data: 'file' },
      ]),
    },
    {
      label: 'implicit parent dir before file conflict',
      gz: buildTarGz([
        { name: 'bin/sub.txt', data: 'sub' },
        { name: 'BIN', data: 'file' },
      ]),
    },
    {
      label: 'missing EOF zero marker',
      gz: buildTarGz([{ name: 'codex-package.json', data: '{}' }], Buffer.alloc(0)),
    },
    {
      label: 'PAX linkpath',
      gz: buildTarGz([
        { name: '././@PaxHeader', type: 'x', data: paxRecord('linkpath', '/etc/passwd') },
        { name: 'bin/ok', data: 'x' },
      ]),
    },
    {
      label: 'PAX invalid size',
      gz: buildTarGz([
        { name: '././@PaxHeader', type: 'x', data: paxRecord('size', '0x10') },
        { name: 'bin/ok', data: 'x' },
      ]),
    },
    {
      label: 'dangling PAX',
      gz: buildTarGz([{ name: '././@PaxHeader', type: 'x', data: paxRecord('mtime', '1') }]),
    },
    {
      label: 'nested PAX',
      gz: buildTarGz([
        { name: '././@PaxHeader', type: 'x', data: paxRecord('mtime', '1') },
        { name: '././@PaxHeader', type: 'x', data: paxRecord('mtime', '2') },
        { name: 'bin/ok', data: 'x' },
      ]),
    },
    {
      label: 'non-zero trailing data after EOF marker',
      gz: buildTarGz(
        [{ name: 'codex-package.json', data: '{}' }],
        Buffer.concat([Buffer.alloc(512, 0), Buffer.alloc(512, 0x41)]),
      ),
    },
  ]

  for (const { label, gz } of hostileCases) {
    await assert.rejects(() => inspectTarGzStream(gz), `expected rejection for ${label}`)
  }

  // Bad header checksum
  const rawTar = buildTarBuffer([{ name: 'bin/ok', data: 'hello' }])
  rawTar[10] ^= 0xff
  await assert.rejects(() => inspectTarGzStream(gzipSync(rawTar)), /checksum/)

  // Truncated payload
  const fullTar = buildTarBuffer([{ name: 'bin/ok', data: Buffer.alloc(1024, 0x61) }])
  await assert.rejects(() => inspectTarGzStream(gzipSync(fullTar.subarray(0, 700))), /Truncated/)

  // Decompression bomb cap (zeros compress tiny but exceed maxBytes)
  const bombGz = buildTarGz([{ name: 'bin/big', data: Buffer.alloc(64 * 1024, 0) }])
  await assert.rejects(() => inspectTarGzStream(bombGz, { maxBytes: 4096 }), /limit|maxOutputLength|length/i)

  // maxEntries cap
  const manyGz = buildTarGz([
    { name: 'a', data: '1' },
    { name: 'b', data: '2' },
    { name: 'c', data: '3' },
  ])
  await assert.rejects(() => inspectTarGzStream(manyGz, { maxEntries: 2 }), /entry count/i)
})

test('extractCodexTarGzStream enforces exact catalog inventory, SHA-256, size, permissions, and abort signal', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'free-codex-archive-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))

  const manifestData = JSON.stringify({ layoutVersion: 1, version: '0.178.0' })
  const serverData = 'server-executable-payload'
  const rgData = 'rg-executable-payload'

  const gz = buildTarGz([
    { name: 'codex-package.json', mode: 0o644, data: manifestData },
    { name: 'bin/codex-app-server', mode: 0o755, data: serverData },
    { name: 'codex-path/rg', mode: 0o755, data: rgData },
  ])
  const archivePath = join(dir, 'codex.tar.gz')
  writeFileSync(archivePath, gz)

  const catalog = makeSyntheticCatalog(gz, [
    { path: 'codex-package.json', data: manifestData, executable: false },
    { path: 'bin/codex-app-server', data: serverData, executable: true },
    { path: 'codex-path/rg', data: rgData, executable: true },
  ])

  // 1. Clean catalog-driven extraction from file on disk (including empty manifest resourcesDir like macOS)
  const okDest = join(dir, 'ok')
  const progressCalls: Array<[number, number]> = []
  const extracted = await extractCodexTarGzStream(archivePath, okDest, {
    catalog: { ...catalog, manifest: { pathDir: 'codex-path', resourcesDir: 'codex-resources' } },
    onProgress: (done, total) => progressCalls.push([done, total]),
  })
  assert.equal(extracted.archiveSha256, sha256(gz))
  assert.equal(extracted.files.length, 3)
  assert.equal(readFileSync(join(okDest, 'bin/codex-app-server'), 'utf8'), serverData)
  assert.equal(lstatSync(join(okDest, 'codex-resources')).isDirectory(), true)
  assert.ok(progressCalls.length > 0)
  assert.equal(progressCalls.at(-1)?.[0], catalog.archive.expandedSize)
  if (process.platform !== 'win32') {
    assert.equal(lstatSync(join(okDest, 'bin/codex-app-server')).mode & 0o777, 0o700)
    assert.equal(lstatSync(join(okDest, 'codex-package.json')).mode & 0o777, 0o600)
  }

  // 2. Extra file not in catalog is rejected
  const extraGz = buildTarGz([
    { name: 'codex-package.json', mode: 0o644, data: manifestData },
    { name: 'bin/codex-app-server', mode: 0o755, data: serverData },
    { name: 'bin/evil.dll', mode: 0o755, data: 'evil' },
    { name: 'codex-path/rg', mode: 0o755, data: rgData },
  ])
  const extraCatalog: CodexArchiveCatalog = {
    archive: { size: extraGz.length, sha256: sha256(extraGz), expandedSize: catalog.archive.expandedSize + 4 },
    files: catalog.files,
  }
  await assert.rejects(
    () => extractCodexTarGzStream(extraGz, join(dir, 'extra'), { catalog: extraCatalog }),
    /Unexpected file not present in pinned Codex catalog/,
  )

  // 3. Missing expected catalog file is rejected
  const missingCatalog: CodexArchiveCatalog = {
    archive: catalog.archive,
    files: [
      ...catalog.files,
      { path: 'bin/codex-exec-server', size: 10, sha256: 'a'.repeat(64), executable: true },
    ],
  }
  await assert.rejects(
    () => extractCodexTarGzStream(gz, join(dir, 'missing'), { catalog: missingCatalog }),
    /Missing expected file/,
  )

  // 4. Wrong per-file SHA-256 is rejected even if archive SHA-256 matches
  const badFileShaCatalog: CodexArchiveCatalog = {
    archive: catalog.archive,
    files: catalog.files.map((f) => (f.path === 'codex-path/rg' ? { ...f, sha256: 'f'.repeat(64) } : f)),
  }
  await assert.rejects(
    () => extractCodexTarGzStream(gz, join(dir, 'bad-file-sha'), { catalog: badFileShaCatalog }),
    /extracted file SHA-256 mismatch/,
  )

  // 5. Wrong archive SHA-256 is rejected
  const badArchiveShaCatalog: CodexArchiveCatalog = {
    archive: { ...catalog.archive, sha256: '0'.repeat(64) },
    files: catalog.files,
  }
  await assert.rejects(
    () => extractCodexTarGzStream(gz, join(dir, 'bad-arch-sha'), { catalog: badArchiveShaCatalog }),
    /archive SHA-256 mismatch/,
  )

  // 6. Pre-aborted signal cancels cleanly without creating destDir
  const controller = new AbortController()
  controller.abort()
  const abortedDir = join(dir, 'aborted')
  await assert.rejects(
    () => extractCodexTarGzStream(gz, abortedDir, { catalog, signal: controller.signal }),
    /cancelled/,
  )
  assert.equal(existsSync(abortedDir), false)

  // 7. Non-empty destDir is rejected
  const populated = join(dir, 'populated')
  mkdirSync(populated)
  writeFileSync(join(populated, 'preexisting.dll'), 'evil')
  await assert.rejects(
    () => extractCodexTarGzStream(gz, populated, { catalog }),
    /non-empty directory/,
  )

  // 8. Premature Readable close without error rejects instead of hanging
  const closedSource = new Readable({
    read() {
      this.push(gz.subarray(0, 16))
      this.destroy()
    },
  })
  await assert.rejects(
    () => inspectTarGzStream(closedSource),
    /closed prematurely|unexpected end/i,
  )

  // 9. Abort while idle Readable never pushes rejects immediately with cancelled
  const idleAbort = new AbortController()
  const idleSource = new Readable({ read() {} })
  setTimeout(() => idleAbort.abort(), 15)
  await assert.rejects(
    () => inspectTarGzStream(idleSource, { signal: idleAbort.signal }),
    /cancelled/,
  )

  // 10. Multi-chunk streaming (>100 KiB payload), PAX path, and 0-byte file extraction
  const bigPayload = Buffer.alloc(110 * 1024, 0x5a)
  const paxLongPath = 'codex-resources/sub/nested-helper-name.bin'
  const multiGz = buildTarGz([
    { name: 'codex-package.json', mode: 0o644, data: manifestData },
    { name: 'bin/codex-app-server', mode: 0o755, data: bigPayload },
    { name: 'codex-path/empty.marker', mode: 0o644, data: '' },
    { name: '././@PaxHeader', type: 'x', data: paxRecord('path', paxLongPath) },
    { name: 'placeholder', mode: 0o755, data: 'pax-payload' },
  ])
  const multiCatalog = makeSyntheticCatalog(multiGz, [
    { path: 'codex-package.json', data: manifestData, executable: false },
    { path: 'bin/codex-app-server', data: bigPayload, executable: true },
    { path: 'codex-path/empty.marker', data: '', executable: false },
    { path: paxLongPath, data: 'pax-payload', executable: true },
  ])
  const tinyChunks = new Readable({
    read() {
      for (let i = 0; i < multiGz.length; i += 97) {
        this.push(multiGz.subarray(i, i + 97))
      }
      this.push(null)
    },
  })
  const multiDest = join(dir, 'multi')
  const multiRes = await extractCodexTarGzStream(tinyChunks, multiDest, { catalog: multiCatalog })
  assert.equal(multiRes.files.length, 4)
  assert.equal(readFileSync(join(multiDest, 'bin/codex-app-server')).equals(bigPayload), true)
  assert.equal(readFileSync(join(multiDest, 'codex-path/empty.marker')).length, 0)
  assert.equal(readFileSync(join(multiDest, ...paxLongPath.split('/')), 'utf8'), 'pax-payload')
})
