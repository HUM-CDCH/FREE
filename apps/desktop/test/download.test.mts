import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
  linkSync,
  symlinkSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { download } from '../src/download.ts'
const bytes = Buffer.alloc(131_072, 48)
bytes.write('prefix')
const hash = (b) => createHash('sha256').update(b).digest('hex')
const file = {
  repo: 'publisher/model',
  revision: 'a'.repeat(40),
  name: 'model.safetensors',
  size: bytes.length,
  sha256: hash(bytes),
}
const small = { ...file, name: 'config/file.json', size: 2, sha256: hash('{}') }
const at = 12345
const range = 'bytes ' + at + '-' + (file.size - 1) + '/' + file.size
const res206 = (body = bytes.subarray(at), cr = range, headers = {}) =>
  new Response(body, { status: 206, headers: { 'Content-Range': cr, ...headers } })
function create(t) {
  const base = mkdtempSync(join(tmpdir(), 'free-weights-')),
    root = join(base, 'FREE models')
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const dir = join(root, file.revision, 'publisher--model'),
    path = join(dir, file.name),
    part = path + '.part'
  const control = new AbortController(),
    values = [],
    requests = []
  const get = (send, files = [file], report = (n) => values.push(n)) =>
    download(root, files, control.signal, report, async (url, params) => {
      const headers = new Headers(params.headers)
      requests.push({ url: new URL(url).href, params, headers })
      return send?.(headers, new URL(url), params)
    })
  function save(content = bytes.subarray(0, at), filename = part) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(filename, content)
  }
  return { root, base, dir, path, part, get, save, control, values, requests }
}
test('Pinned anonymous operation, progress across files, reuse while offline', async (t) => {
  const { path, dir, get, requests, values } = create(t)
  await get((_, u) => new Response(u.pathname.endsWith('.json') ? '{}' : bytes), [file, small])
  assert.equal(requests.length, 2)
  const req = requests[0]
  assert.equal(new URL(req.url).pathname, '/publisher/model/resolve/' + file.revision + '/' + file.name)
  assert.equal(req.params.redirect, 'manual')
  for (const name of ['authorization', 'cookie', 'proxy-authorization']) assert.equal(req.headers.get(name), null)
  assert.equal(req.headers.get('accept-encoding'), 'identity')
  assert.deepEqual(readFileSync(path), bytes)
  assert.equal(readFileSync(join(dir, small.name), 'utf8'), '{}')
  assert.equal(values.at(-1), file.size + 2)
  await get(() => {
    throw Error('offline')
  }, [file, small])
  assert.equal(requests.length, 2)
})
test('Process loss, range and relative plus signed HTTPS redirects', async (t) => {
  const { path, part, get, requests, save, values } = create(t)
  save()
  await get((headers, url) => {
    assert.equal(headers.get('range'), 'bytes=' + at + '-')
    if (requests.length === 1) return new Response(null, { status: 302, headers: { location: '/api/local' } })
    if (requests.length === 2)
      return new Response(null, {
        status: 307,
        headers: { location: 'https://cas-bridge.xethub.hf.co/file?X-Signature=private' },
      })
    return res206()
  })
  assert.equal(requests.length, 3)
  assert.equal(values.at(-1), file.size)
  assert(!existsSync(part))
  assert.deepEqual(readFileSync(path), bytes)
})
for (const state of ['valid part', 'oversize', 'corrupt', 'damaged final', 'server ignores Range'])
  test('Repair ' + state, async (t) => {
    const { path, get, requests, save } = create(t)
    if (state === 'valid part') save(bytes)
    if (state === 'oversize') save(Buffer.alloc(file.size + 1))
    if (state === 'corrupt') save(Buffer.alloc(file.size))
    if (state === 'damaged final') save(Buffer.alloc(file.size), path)
    if (state === 'server ignores Range') save()
    await get(() => new Response(bytes))
    assert.equal(requests.length, state === 'valid part' ? 0 : 1)
    assert.deepEqual(readFileSync(path), bytes)
  })
test('Cancelled before network', async (t) => {
  const { control, get, requests } = create(t)
  control.abort()
  await assert.rejects(get(), /^Error: download_cancelled$/)
  assert.equal(requests.length, 0)
})
test('Cancelling a stalled transfer keeps bytes for a verified restart', { timeout: 8000 }, async (t) => {
  const { control, get, part, path, root } = create(t)
  let sent
  const transfer = get(
    () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(bytes.subarray(0, at))
          },
        }),
      ),
    [file],
    (n) => {
      if (n > 0) {
        sent = n
        control.abort()
      }
    },
  )
  const timer = setTimeout(() => control.abort(), 2200)
  try {
    await assert.rejects(transfer, /^Error: download_cancelled$/)
  } finally {
    clearTimeout(timer)
  }
  assert.equal(sent, at)
  assert.equal(statSync(part).size, at)
  assert(!existsSync(path))
  const next = new AbortController()
  await download(
    root,
    [file],
    next.signal,
    () => {},
    async (u, p) => {
      assert.equal(new Headers(p.headers).get('Range'), 'bytes=' + at + '-')
      return res206()
    },
  )
  assert.deepEqual(readFileSync(path), bytes)
})
test('Corrupt prefix is never published and cannot poison next retry', async (t) => {
  const { get, save, path, values } = create(t)
  save(Buffer.alloc(at))
  await assert.rejects(
    get(() => res206()),
    /^Error: download_failed$/,
  )
  assert(!existsSync(path))
  assert(!values.includes(file.size))
  await get((h) => {
    assert(!h.has('range'))
    return new Response(bytes)
  })
  assert.deepEqual(readFileSync(path), bytes)
})
for (const [kind, reply] of Object.entries({
  status: () => new Response('no', { status: 404 }),
  unknown: () => new Response(null, { status: 416 }),
  forbidden: () => {
    throw Error('PRIVATE path or token')
  },
  redirect: () => new Response(null, { status: 301, headers: { location: 'https://huggingface.co/' } }),
  wrongStart: () => res206(undefined, 'bytes 0-' + (file.size - 1) + '/' + file.size),
  wrongEnd: () => res206(undefined, 'bytes ' + at + '-' + (file.size - 2) + '/' + file.size),
  wrongTotal: () => res206(undefined, range + '1'),
  gzip: () => res206(undefined, range, { 'content-encoding': 'gzip' }),
  length: () => res206(undefined, range, { 'content-length': '3' }),
  fullWithRange: () => new Response(bytes, { headers: { 'content-range': range } }),
  short: () => res206(bytes.subarray(at, -3)),
  overflow: () => res206(bytes.subarray(at - 1)),
  unverified: () => res206(Buffer.alloc(file.size - at)),
  missingRange: () => new Response(bytes.subarray(at), { status: 206 }),
  interrupted: () =>
    new Response(
      new ReadableStream({
        start(c) {
          c.error(Error('private'))
        },
      }),
    ),
  ...Object.fromEntries(
    [
      'http://hf.co/insecure',
      'https://hf.co@private.invalid/',
      'https://user@hf.co/a',
      'https://fauxhuggingface.co/',
      'https://private.invalid.hf.co:9443/a',
      'https://hf.co.private.invalid/',
      'file:///file',
      'https://127.0.0.1/',
      'https://private.invalid/',
    ].map((url, i) => ['offsite' + i, () => new Response(null, { status: 302, headers: { location: url } })]),
  ),
})) {
  test('Reject ' + kind, async (t) => {
    const { get, requests, path, values, save } = create(t)
    save()
    await assert.rejects(get(reply), /^Error: download_failed$/)
    assert(!existsSync(path))
    assert(!values.includes(file.size))
    if (kind.startsWith('offsite')) assert.equal(requests.length, 1)
    if (kind === 'redirect') assert(requests.length <= 10)
  })
}
for (const state of ['root', 'revision', 'target', 'partial', 'final', 'during'])
  test('Protect linked ' + state, async (t) => {
    const { base, root, dir, get, path, part } = create(t)
    const other = join(base, 'elsewhere')
    mkdirSync(other)
    const keep = join(other, 'keep')
    writeFileSync(keep, 'private')
    if (['root', 'revision', 'target'].includes(state)) {
      const here = state === 'root' ? root : state === 'revision' ? dirname(dir) : dir
      mkdirSync(dirname(here), { recursive: true })
      symlinkSync(other, here, 'junction')
    } else {
      mkdirSync(dir, { recursive: true })
      if (state !== 'during') linkSync(keep, state === 'partial' ? part : path)
    }
    await assert.rejects(
      get(() => {
        if (state === 'during') linkSync(part, join(other, 'exposed'))
        return new Response(bytes)
      }),
      /^Error: download_failed$/,
    )
    assert.equal(readFileSync(keep, 'utf8'), 'private')
    if (existsSync(join(other, 'exposed'))) assert.equal(statSync(join(other, 'exposed')).size, 0)
  })
test('Resume after 416 next attempt with no poisoned Range', async (t) => {
  const { save, path, get } = create(t)
  save()
  await assert.rejects(
    get(() => new Response(null, { status: 416 })),
    /^Error: download_failed$/,
  )
  await get((h) => {
    assert(!h.has('range'))
    return new Response(bytes)
  })
  assert.deepEqual(readFileSync(path), bytes)
})
test('No write beyond declared length, including >4GB metadata', async (t) => {
  const { get, path, values } = create(t)
  await assert.rejects(
    get(() => new Response('X'), [{ ...file, size: 5_367_138_000 }]),
    /^Error: download_failed$/,
  )
  assert(!existsSync(path))
  assert(!values.includes(5_367_138_000))
})
