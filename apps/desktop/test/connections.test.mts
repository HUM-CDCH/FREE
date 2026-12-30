import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { Queue } from '../src/queue.ts'
import { Connections, containsAuthUrl, deleteKeyringAccount, effectiveRolesOf, httpBaseUrl } from '../src/connections.ts'
const key = 'opaque-' + randomUUID()
const spec = { provider: 'openai', model: 'gpt-test', apiKey: key }
const local = { provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:19000/v1/', model: 'manual/org-model:9b' }
const codex = { provider: 'codex-cli', model: 'gpt-codex' }
const clean = (v) => assert.equal(JSON.stringify(v).includes(key), false)
function store(t) {
  const root = mkdtempSync(join(tmpdir(), 'free-credentials-'))
  const file = join(root, 'desktop.sqlite')
  const entries = new Map<string, string>()
  const profile = randomUUID()
  let locked = false,
    calls = 0
  const entry = async (service: string, account: string) => {
    ++calls
    clean([service, account])
    const id = service + '/' + account
    function guard() {
      if (locked) throw Error('locked ' + key)
    }
    return {
      async setPassword(value) {
        guard()
        entries.set(id, value)
      },
      async getPassword() {
        guard()
        return entries.get(id) ?? null
      },
      async deleteCredential() {
        guard()
        return entries.delete(id)
      },
    }
  }
  const databases: DatabaseSync[] = []
  function open(user = profile) {
    const db = new DatabaseSync(file)
    databases.push(db)
    const q = new Queue(db)
    return new Connections(q, user, entry)
  }
  function scan() {
    for (const name of readdirSync(root)) assert.equal(readFileSync(join(root, name)).includes(key), false, name)
  }
  t.after(() => {
    for (const db of databases) if (db.isOpen) db.close()
    try {
      scan()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  const c = open()
  return { open, c, entries, scan, lock: () => (locked = true), unlock: () => (locked = false), count: () => calls }
}
test('roles separate, deferred first use, canonical URLs, atomic changes', async (t) => {
  const { c, open, count } = store(t)
  assert.equal(c.current('extract'), undefined)
  const a = await c.add(codex),
    b = await c.add(local)
  assert.notEqual(a.id, b.id)
  assert.equal(a.baseUrl, 'codex://local')
  assert.equal(b.baseUrl, 'http://127.0.0.1:19000/v1')
  assert.equal((await c.load(a)).apiKey, undefined)
  assert.equal((await c.load(b)).apiKey, undefined)
  assert.equal(count(), 0)
  c.assign({ chat: a.id, schema: a.id, extract: b.id })
  assert.throws(() => c.assign({ chat: b.id, schema: randomUUID() }))
  assert.deepEqual(c.current('chat'), a)
  assert.deepEqual(open().current('extract'), b)
  assert.equal((await c.load(a)).providerId, 'codex-cli')
  c.assign({ chat: null })
  assert.equal(c.current('chat'), undefined)
  assert.deepEqual(c.current('schema'), a)
})
test('key retained only for current session, route remains fixed', async (t) => {
  const { c, open, scan, count } = store(t)
  const a = await c.add(spec)
  c.assign({ extract: a.id })
  clean([a, c.list(), c.current('extract')])
  assert.equal(a.credential, 'session')
  assert.equal(a.baseUrl, 'https://api.openai.com/v1')
  assert.equal((await c.load(a)).apiKey, key)
  scan()
  const d = open()
  await assert.rejects(() => d.load(a), /credential_missing/)
  assert.equal(count(), 0)
  await c.forget(a.id)
  await assert.rejects(() => c.load(a))
  await assert.rejects(() => c.load(c.list().find((x) => x.id === a.id)))
})
test('remember, relaunch, independent connections and removal', async (t) => {
  const { c, open, entries, scan } = store(t)
  const a = await c.add({ ...spec, remember: true }),
    b = await c.add({ ...spec, apiKey: 'other-value', remember: true })
  assert.equal(entries.size, 2)
  assert.equal(a.credential, 'remembered')
  const d = open()
  const model = await d.load(a)
  assert.equal(model.id, a.model)
  assert.equal(model.providerId, 'openai')
  assert.equal(model.apiKey, key)
  assert.equal(model.baseUrl, a.baseUrl)
  assert.ok(model.contextTokens > model.maxTokens && model.maxTokens > 0)
  clean([a, b, d.list()])
  scan()
  await d.forget(a.id)
  assert.equal(entries.size, 1)
  await assert.rejects(() => d.load(a))
  assert.equal((await d.load(b)).apiKey, 'other-value')
  await assert.rejects(() => open().load(a))
})
test('profile, id, provider, URL, model, parameters and credential cannot be swapped', async (t) => {
  const { c, open } = store(t)
  const a = await c.add({ ...local, remember: true, apiKey: key })
  for (const delta of [
    { baseUrl: 'https://example.invalid/v1' },
    { id: randomUUID() },
    { provider: 'openai' },
    { model: 'different' },
    { credential: 'none' },
    { maxTokens: 1 },
  ]) {
    await assert.rejects(() => c.load({ ...a, ...delta }))
  }
  try {
    const d = open(randomUUID())
    await assert.rejects(() => d.load(a))
  } catch (e) {
    if (e.code === 'ERR_ASSERTION') throw e
    clean(String(e))
  }
  const b = await c.add({ ...local, baseUrl: 'https://example.invalid/v1' })
  assert.equal((await c.load(b)).apiKey, undefined)
  assert.equal((await c.load(a)).apiKey, key)
})
test('locked keychain surfaces a safe error, fails closed while remembered keys exist, and permits session-only without remembered keys', async (t) => {
  const { c, open, lock, unlock, entries } = store(t)
  // Without active remembered connections, a locked keychain still rejects remember:true while allowing session-only.
  lock()
  await assert.rejects(
    () => c.add({ ...spec, remember: true }),
    (e: Error) => {
      clean(String(e))
      return e.message === 'keyring_unavailable'
    },
  )
  const b = await c.add(spec)
  assert.equal((await c.load(b)).apiKey, key)
  unlock()
  // Once a remembered connection exists and the keychain locks, adding ANY new connection MUST fail closed
  // with keyring_unavailable (P4R4-5: never persist unscreened metadata when remembered secrets cannot be read).
  const a = await c.add({ ...spec, remember: true })
  lock()
  for (const op of [() => c.add({ ...spec, remember: true }), () => c.add(spec), () => open().load(a), () => c.forget(a.id)])
    await assert.rejects(op, (e: Error) => {
      clean(String(e))
      return e.message === 'keyring_unavailable'
    })
  unlock()
  await c.forget(a.id)
  assert.equal(entries.size, 0)
})
test('provider and model fields cannot smuggle credentials', async (t) => {
  const { c, entries } = store(t)
  for (const values of [
    { ...spec, apiKey: undefined },
    { ...codex, apiKey: key },
    { ...spec, provider: 'unknown' },
    { ...codex, model: '' },
    { ...spec, apiKey: 'x\r\ny' },
    { ...spec, model: 'prefix ' + key },
    { ...spec, model: key },
    { ...spec, baseUrl: 'https://example.invalid/v1' },
  ]) {
    await assert.rejects(
      () => c.add(values),
      (e) => {
        clean(String(e))
        return true
      },
    )
  }
  assert.equal(entries.size, 0)
  assert.deepEqual(c.list(), [])
})
test('unsafe destinations rejected before keychain', async (t) => {
  const { c, count } = store(t)
  for (const baseUrl of [
    'https://example.invalid/?access_token=' + key,
    'https://test:' + key + '@example.invalid/v1',
    'https://example.invalid/foo#' + key,
    'https://example.invalid/' + key,
    'http://remote.invalid/v1',
    'file:///tmp',
    'javascript:alert(1)',
    'http://localhost.example.invalid',
    'https://no space',
  ]) {
    await assert.rejects(
      () => c.add({ ...local, baseUrl, apiKey: key, remember: true }),
      (e) => {
        clean(String(e))
        return true
      },
    )
  }
  assert.equal(count(), 0)
  assert.deepEqual(c.list(), [])
})
test('forgotten remembered key cannot be reselected or sent anonymously', async (t) => {
  const { c } = store(t)
  const a = await c.add({ ...local, apiKey: key, remember: true })
  c.assign({ extract: a.id })
  await c.forget(a.id)
  await assert.rejects(() => c.load(a))
  const item = c.list().find((i) => i.id === a.id)
  if (item) await assert.rejects(() => c.load(item))
  assert.throws(() => c.assign({ extract: a.id }))
})
test('only an empty session at its original target can be authorized again', async (t) => {
  const { c, open } = store(t)
  const target = await c.add({ ...local, apiKey: key })
  const chat = await c.add(codex)
  c.assign({ extract: target.id, chat: chat.id })
  assert.deepEqual(c.missingSessions(), [])
  const second = open()
  assert.deepEqual(second.missingSessions(), [target.id])
  await assert.rejects(open('other').reauthorize(target, key))
  for (const change of [
    { extra: true },
    { baseUrl: 'https://example.invalid' },
    { credential: 'none' },
    { provider: 'openai' },
    { model: 'other' },
    { id: randomUUID() },
  ])
    await assert.rejects(second.reauthorize({ ...target, ...change }, key))
  for (const k of ['', ' ', 'a\nb', null, 7, target.model]) await assert.rejects(second.reauthorize(target, k))
  const attempts = await Promise.allSettled([second.reauthorize(target, key), second.reauthorize(target, 'other')])
  assert.deepEqual(
    attempts.map((r) => r.status),
    ['fulfilled', 'rejected'],
  )
  assert.deepEqual(second.missingSessions(), [])
  assert.equal((await second.load(target)).apiKey, key)
  assert.deepEqual(second.current('extract'), target)
  assert.deepEqual(second.current('chat'), chat)
  for (const other of [chat, await c.add(local), await c.add({ ...spec, remember: true })])
    await assert.rejects(second.reauthorize(other, key))
  await second.forget(target.id)
  await assert.rejects(second.reauthorize(target, key))
  await assert.rejects(c.load(target))
})
test('only strip an endpoint suffix from the URL path, preserving its host', async (t) => {
  const { c, open } = store(t)
  for (const [baseUrl, canonical] of [
    ['https://chat/completions', 'https://chat/completions'],
    ['https://example.invalid/v1/chat/completions/', 'https://example.invalid/v1'],
    ['https://münchen.example.invalid/v1', new URL('https://münchen.example.invalid/v1').href],
  ]) {
    const target = await c.add({ ...local, baseUrl, apiKey: key })
    assert.equal(target.baseUrl, canonical)
    const second = open()
    await second.reauthorize(target, key)
    assert.equal((await second.load(target)).baseUrl, canonical)
  }
})

test('Template follows Assistant and neither role silently uses the extraction provider', async (t) => {
  const { c } = store(t)
  const ext = await c.add(local)
  const chat = await c.add(codex)
  const schema = await c.add(spec)

  assert.equal(c.effective('extract'), undefined)
  assert.equal(c.effective('chat'), undefined)
  assert.equal(c.effective('schema'), undefined)
  assert.deepEqual(c.effectiveRoles(), { chat: null, schema: null, extract: null })

  // Fields alone does not authorize chat or template requests.
  c.assign({ extract: ext.id })
  assert.equal(c.current('chat'), undefined)
  assert.equal(c.current('schema'), undefined)
  assert.deepEqual(c.effective('extract'), ext)
  assert.equal(c.effective('chat'), undefined)
  assert.equal(c.effective('schema'), undefined)
  assert.deepEqual(c.effectiveRoles(), { chat: null, schema: null, extract: ext.id })

  // Assign chat explicitly: schema inherits chat, even if an earlier Setup finishes saving.
  c.assign({ chat: chat.id })
  c.assign({ chat: schema.id, schema: schema.id }, { onlyIfUnset: ['chat', 'schema'] })
  assert.equal(c.current('schema'), undefined)
  assert.deepEqual(c.effective('chat'), chat)
  assert.deepEqual(c.effective('schema'), chat)
  assert.deepEqual(c.effective('extract'), ext)
  assert.deepEqual(c.effectiveRoles(), { chat: chat.id, schema: chat.id, extract: ext.id })

  // Assign schema explicitly: all three distinct
  c.assign({ schema: schema.id })
  assert.deepEqual(c.effective('schema'), schema)
  assert.deepEqual(c.effective('chat'), chat)
  assert.deepEqual(c.effective('extract'), ext)
  assert.deepEqual(c.effectiveRoles(), { chat: chat.id, schema: schema.id, extract: ext.id })

  // Clear extract: chat and schema keep their explicit values, extract is undefined
  c.assign({ extract: null, schema: null })
  assert.equal(c.effective('extract'), undefined)
  assert.deepEqual(c.effective('chat'), chat)
  assert.deepEqual(c.effective('schema'), chat)
  assert.deepEqual(c.effectiveRoles(), { chat: chat.id, schema: chat.id, extract: null })
  assert.deepEqual(effectiveRolesOf({ chat, schema: undefined, extract: undefined }), {
    chat: chat.id,
    schema: chat.id,
    extract: null,
  })
  assert.throws(() => c.effective('bogus' as any), /invalid_connection/)
})

test('containsAnySecret fails closed with keyring_unavailable when keychain is locked for an active remembered key, and screens Codex auth URLs', async (t) => {
  const { c, open, lock, unlock } = store(t)
  await c.add(local)
  const remembered = await c.add({ ...spec, remember: true })

  // Codex OAuth and device login URLs are always flagged synchronously, even when keychain is locked.
  for (const url of [
    'https://auth.openai.com/oauth/authorize?response_type=code&state=abc123',
    'https://auth.openai.com/codex/device?user_code=ABCD-EFGH',
    'Paste HTTPS://AUTH.OPENAI.COM/oauth/authorize?state=upper in chat',
  ]) {
    assert.equal(c.containsActiveSecret(url), true)
    assert.equal(await c.containsAnySecret(url), true)
  }

  // Fresh restart with locked keychain and an active remembered connection MUST fail closed.
  lock()
  const restarted = open()
  await assert.rejects(
    () => restarted.containsAnySecret('ordinary text'),
    (e: Error) => {
      clean(String(e))
      return e.message === 'keyring_unavailable'
    },
  )
  await assert.rejects(
    () => restarted.containsAnySecret(`pasted ${key}`),
    (e: Error) => {
      clean(String(e))
      return e.message === 'keyring_unavailable'
    },
  )

  // Unlock, forget the remembered connection, re-lock: local-only connections do NOT fail when keychain is locked.
  unlock()
  await restarted.forget(remembered.id)
  lock()
  const localOnly = open()
  assert.equal(await localOnly.containsAnySecret('ordinary text'), false)
})

test('containsAnySecret detects externally rotated remembered credentials immediately after prior caching and clears deleted ones', async (t) => {
  const { c, entries, lock, unlock } = store(t)
  const target = await c.add({ ...spec, remember: true })
  // Load once so the original secret is cached in memory.
  assert.equal((await c.load(target)).apiKey, key)
  assert.equal(c.containsActiveSecret(`old ${key}`), true)

  // Externally rotate the credential in the OS keychain without reloading via Connections.load().
  const rotatedKey = 'sk-rotated-keychain-secret-999'
  for (const k of entries.keys()) entries.set(k, rotatedKey)

  // Screening MUST read fresh from keychain and immediately catch the rotated secret.
  assert.equal(await c.containsAnySecret(`pasted ${rotatedKey}`), true)
  // Cache is refreshed with the new secret.
  assert.equal(c.containsActiveSecret(`cached ${rotatedKey}`), true)

  // Locking keychain after caching MUST still fail closed for non-matching text so rotation while locked cannot bypass screening.
  lock()
  await assert.rejects(
    () => c.containsAnySecret('ordinary text'),
    (e: Error) => e.message === 'keyring_unavailable',
  )
  unlock()

  // Externally deleting the keychain entry clears stale cached secret cleanly.
  entries.clear()
  assert.equal(await c.containsAnySecret('ordinary text'), false)
  assert.equal(c.containsActiveSecret(`cached ${rotatedKey}`), false)
})

test('containsAuthUrl and Connections secret screening detect literal Unicode-escaped auth URLs without flagging Windows paths (#4)', async (t) => {
  const { c } = store(t)
  await c.add(local)

  for (const escaped of [
    'Source https:\\u002f\\u002falice:secret@example.org',
    'https\\u003a\\u002f\\u002fauth.openai.com\\u002foauth\\u002fauthorize?state=1',
    'https://alice:\\u0073ecret@example.org/v1',
    'https:\\u002F\\u002Fauth.openai.com\\u002Fcodex\\u002Fdevice?user_code=ABCD',
    'h\\u0074tps://alice:secret@example.org',
  ]) {
    assert.equal(containsAuthUrl(escaped), true, `expected containsAuthUrl to catch: ${escaped}`)
    assert.equal(c.containsActiveSecret(escaped), true)
    assert.equal(await c.containsAnySecret(escaped), true)
  }

  for (const benign of [
    'C:\\Users\\alice\\Documents\\register.pdf',
    '\\\\fileserver\\archive\\1850\\census.pdf',
    'See https:\\u002f\\u002fexample.org\\u002fdocs (no credentials)',
    'Contact alice@example.org about C:\\Users\\bob\\notes.txt',
    '{"website":"https://example.org","email":"editor@example.org"}',
    '<https://example.org>, editor@example.org',
    '(https://example.org) editor@example.org',
    '[https://example.org],editor@example.org',
  ]) {
    assert.equal(containsAuthUrl(benign), false, `expected containsAuthUrl to allow benign text: ${benign}`)
    assert.equal(c.containsActiveSecret(benign), false)
    assert.equal(await c.containsAnySecret(benign), false)
  }

  // #2: Valid RFC 3986 userinfo characters (apostrophes, parentheses) and IPv6 hosts are caught!
  for (const rfc3986Cred of [
    'https://alice:secret@[::1]:8080/v1',
    'https://user:pass@[::1]:8080/v1',
    'https://alice:p[ass]@example.org/v1',
    'https://reader:p(ass)@example.org/file',
    "https://O'Neil:example@example.org/doc",
    'https://auth.openai.com/oauth/authorize?label=(test)&state=PRIVATE',
    "https://auth.openai.com/oauth/authorize?user=O'Neil&state=PRIVATE",
    'https://auth.openai.com/oauth/authorize?scope[]=openid&state=EXAMPLE',
    'https://auth.openai.com./oauth/authorize?state=EXAMPLE',
    'https://auth.openai.com/oauth/authorize?claims={%22a%22:1}&state=EXAMPLE',
  ]) {
    assert.equal(containsAuthUrl(rfc3986Cred), true, `expected containsAuthUrl to catch: ${rfc3986Cred}`)
    assert.equal(c.containsActiveSecret(rfc3986Cred), true)
    assert.equal(await c.containsAnySecret(rfc3986Cred), true)
  }

  // #4: deleteKeyringAccount deletes existing credentials and fails closed with keyring_unavailable when locked.
  const kr = new Map<string, string>([['acct-1', 'sk-secret']])
  let krLocked = true
  const factory = async (_svc: string, account: string) => ({
    async getPassword() { if (krLocked) throw Error('locked'); return kr.get(account) ?? null },
    async setPassword(v: string) { if (krLocked) throw Error('locked'); kr.set(account, v) },
    async deleteCredential() { if (krLocked) throw Error('locked'); return kr.delete(account) },
  })
  await assert.rejects(
    deleteKeyringAccount('acct-1', factory),
    (err: Error) => err.message === 'keyring_unavailable',
  )
  assert.equal(kr.has('acct-1'), true)
  krLocked = false
  await deleteKeyringAccount('acct-1', factory)
  assert.equal(kr.has('acct-1'), false)

  // #5, #7: OpenAI-compatible baseUrl MUST reject queryless Codex device, OAuth, and explicit-port auth.openai.com URLs.
  for (const authEndpoint of [
    'https://auth.openai.com/codex/device',
    'https://auth.openai.com/codex/device/',
    'https://auth.openai.com/codex/device/chat/completions',
    'https://auth.openai.com/oauth',
    'https://auth.openai.com/oauth/authorize',
    'https://auth.openai.com/v1',
    'https://auth.openai.com./v1',
    'https://auth.openai.com:8443/v1',
    'https://auth.openai.com.:8443/v1',
    'https://auth.openai.com:8443/codex/device',
    'https://auth.openai.com./codex/device',
  ]) {
    await assert.rejects(
      c.add({ provider: 'openai-compatible', model: 'manual/test', baseUrl: authEndpoint }),
      (err: Error) => err.message === 'invalid_connection',
      `Connections.add MUST reject auth endpoint: ${authEndpoint}`,
    )
    assert.throws(
      () => httpBaseUrl({ providerId: 'openai-compatible', baseUrl: authEndpoint }),
      (err: Error) => err.message === 'invalid_connection',
      `httpBaseUrl MUST reject auth endpoint: ${authEndpoint}`,
    )
  }
})

test('L3: recoverPendingKeychainCleanup transitions revoked connections to forgotten once keyring deletion succeeds', async () => {
  const db = new DatabaseSync(':memory:')
  const q = new Queue(db)
  db.exec(`CREATE TABLE IF NOT EXISTS preference(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;`)
  const store = new Map<string, string>()
  let locked = false
  const entry = async (_service: string, account: string) => ({
    async getPassword() {
      if (locked) throw Error('locked')
      return store.get(account) ?? null
    },
    async setPassword(secret: string) {
      if (locked) throw Error('locked')
      store.set(account, secret)
    },
    async deleteCredential() {
      if (locked) throw Error('locked')
      return store.delete(account)
    },
  })
  const c = new Connections(q, 'profile-l3', entry)
  const added = await c.add({
    provider: 'openai',
    model: 'gpt-4.1-mini',
    apiKey: 'sk-l3-startup-cleanup-test',
    remember: true,
  })
  assert.equal(store.size, 1)

  // Lock the keychain and remove the connection via applyProviderConfig: state becomes 'revoked' (removal pending).
  locked = true
  await c.applyProviderConfig({
    expectedConfigRevision: c.getConfigRevision(),
    connections: [],
    routes: { interaction: null, schemaSuggestion: null, fields: null, reasoning: null },
    keys: [],
    removedKeys: [],
  })
  const revokedRow = db.prepare('SELECT state FROM connection WHERE id=?').get(added.id) as { state: string }
  assert.equal(revokedRow.state, 'revoked')
  assert.equal(c.list().length, 1, 'revoked connection stays visible as removal pending while locked')

  // Startup cleanup while still locked leaves it revoked.
  await c.recoverPendingKeychainCleanup()
  assert.equal(
    (db.prepare('SELECT state FROM connection WHERE id=?').get(added.id) as { state: string }).state,
    'revoked',
  )

  // Unlock keychain and run startup cleanup: credential is deleted AND connection transitions to 'forgotten'!
  locked = false
  await c.recoverPendingKeychainCleanup()
  assert.equal(store.size, 0, 'pending keychain credential must be deleted')
  assert.equal(
    (db.prepare('SELECT state FROM connection WHERE id=?').get(added.id) as { state: string }).state,
    'forgotten',
    'successful startup keychain cleanup must finalize revoked connection to forgotten (L3)',
  )
  assert.equal(c.list().length, 0)
})
