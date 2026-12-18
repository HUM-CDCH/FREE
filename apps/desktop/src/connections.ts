import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { Queue } from './queue.ts'

const role = z.enum(['chat', 'schema', 'extract'])
const key = z.string().regex(/^[!-~]{1,4096}$/)
export const CODEX_AUTH_URL_RE = /https?:(?:\\?\/){2}auth\.openai\.com\.?(?::\d+)?\\?\/(?:oauth\b|codex\\?\/device\b)/i
export const CREDENTIAL_URL_RE = /https?:(?:\\?\/){2}[^\s/@?#\\"`<>{},]+(?::[^\s/@?#\\"`<>{},]*)?@/i
const PRINTABLE_ASCII_UNICODE_ESCAPE_RE = /\\u00([2-6][0-9a-f]|7[0-9a-e])/gi
export function decodeAsciiEscapesForAuthCheck(text: string): string {
  if (!text.includes('\\')) return text
  return text
    .replace(PRINTABLE_ASCII_UNICODE_ESCAPE_RE, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\\//g, '/')
}
export function containsAuthUrl(text: string): boolean {
  if (!text) return false
  if (CODEX_AUTH_URL_RE.test(text) || CREDENTIAL_URL_RE.test(text)) return true
  if (!text.includes('\\')) return false
  const decoded = decodeAsciiEscapesForAuthCheck(text)
  return decoded !== text && (CODEX_AUTH_URL_RE.test(decoded) || CREDENTIAL_URL_RE.test(decoded))
}
const spec = z.strictObject({
  provider: z.enum(['codex-cli', 'openai', 'openai-compatible']),
  model: z.string().regex(/^[\w][\w.:/+\-]{0,255}$/),
  baseUrl: z.string().max(2048).optional(), apiKey: key.optional(), remember: z.boolean().optional(),
})
export type Role = z.infer<typeof role>
export type Spec = z.infer<typeof spec>
export type CodexAccountPin = { fingerprint?: string }
export type ModelConfig = {
  providerId: Spec['provider']; id: string; baseUrl: string
  contextTokens: number; maxTokens: number; apiKey?: string
  codexAuthEpoch?: number
  codexAccountPin?: CodexAccountPin
}
export function sameModelConfig(a: ModelConfig, b: ModelConfig): boolean {
  return (
    a.providerId === b.providerId &&
    a.id === b.id &&
    a.baseUrl === b.baseUrl &&
    a.apiKey === b.apiKey &&
    a.contextTokens === b.contextTokens &&
    a.maxTokens === b.maxTokens &&
    a.codexAuthEpoch === b.codexAuthEpoch
  )
}
export const pinnedTarget = spec.pick({ provider: true, model: true }).extend({
  id: z.uuid(), baseUrl: z.string().regex(/^(?:codex:\/\/local|https?:\/\/[^\s@?#\\]+)$/),
  contextTokens: z.int().positive(), maxTokens: z.int().positive(),
  credential: z.enum(['none', 'session', 'remembered']),
})
export type Target = Omit<z.infer<typeof pinnedTarget>, 'credential'> & {
  credential: 'none' | 'session' | 'remembered' | 'forgotten'
}
type Entry = { getPassword(): Promise<string | null | undefined>; setPassword(value: string): Promise<void>; deleteCredential(): Promise<boolean> }
type Factory = (service: string, account: string) => Promise<Entry>
const nativeEntry: Factory = async (service, account) => {
  const { AsyncEntry } = await import('@napi-rs/keyring')
  // A Linux kernel keyring may be volatile. Only accept the persistent Secret Service.
  return new AsyncEntry(service, account, { linux: { store: 'secret-service' } })
}

export const ddl = `
CREATE TABLE IF NOT EXISTS connection(
  profile TEXT, id TEXT, target TEXT NOT NULL CHECK(json_valid(target)),
  state TEXT NOT NULL CHECK(state IN ('pending','active','revoked','forgotten')), PRIMARY KEY(profile,id)
) STRICT;
CREATE TABLE IF NOT EXISTS assignment(
  profile TEXT, role TEXT CHECK(role IN ('chat','schema','extract')), id TEXT NOT NULL, PRIMARY KEY(profile,role),
  FOREIGN KEY(profile,id) REFERENCES connection
) STRICT;`

function storage<T>(fn: () => T) {
  try { return fn() }
  catch { throw Error('invalid_connection') }
}

function httpDestination(provider: 'openai' | 'openai-compatible', baseUrl: string | undefined, apiKey: string | undefined, withKey: boolean) {
  if (provider === 'openai') {
    if (!withKey) throw Error('credential_missing')
    const url = 'https://api.openai.com/v1'
    if ((apiKey && url.includes(apiKey)) || (baseUrl !== undefined && baseUrl !== url && baseUrl !== url + '/')) throw Error('invalid_connection')
    return url
  }
  if (!baseUrl || !/^https?:\/\/[^/]/i.test(baseUrl) || /[\s\p{Cc}\\?#@%]/u.test(baseUrl)) throw Error('invalid_connection')
  const url = URL.parse(baseUrl)
  if (!url || url.port === '0' || url.username || url.password) throw Error('invalid_connection')
  const loopback = /^(localhost|127(?:\.\d+){3}|\[::1\])$/.test(url.hostname)
  if ((withKey && !loopback && url.protocol === 'http:') || (apiKey && (baseUrl.includes(apiKey) || url.href.includes(apiKey)))) throw Error('invalid_connection')
  const canonical = url.origin + url.pathname.replace(/\/+$/, '').replace(/(?:\/+chat\/completions)+$/i, '')
  const normalizedHost = url.hostname.toLowerCase().replace(/\.+$/, '')
  if (normalizedHost === 'auth.openai.com' || containsAuthUrl(baseUrl) || containsAuthUrl(url.href) || containsAuthUrl(canonical)) {
    throw Error('invalid_connection')
  }
  return canonical
}

export function destination({ provider, baseUrl, model, apiKey, remember }: Spec, withKey = !!apiKey) {
  if (model.includes('://') || (remember && !apiKey) || (apiKey && model.includes(apiKey))) throw Error('invalid_connection')
  if (provider === 'codex-cli') {
    if (withKey || (baseUrl !== undefined && baseUrl !== 'codex://local') || !/^[\w.:-]{1,122}$/.test(model)) throw Error('invalid_connection')
    return 'codex://local'
  }
  return httpDestination(provider, baseUrl, apiKey, withKey)
}

export function httpBaseUrl(input: { providerId: string; baseUrl?: string; apiKey?: string }): string {
  const { providerId, baseUrl, apiKey } = input
  if (providerId !== 'openai' && providerId !== 'openai-compatible') throw Error('invalid_connection')
  if (baseUrl !== undefined && (typeof baseUrl !== 'string' || baseUrl.length > 2048)) throw Error('invalid_connection')
  if (apiKey !== undefined && !key.safeParse(apiKey).success) throw Error('invalid_connection')
  return httpDestination(providerId, baseUrl, apiKey, !!apiKey)
}

export function effectiveRolesOf(roles: Partial<Record<Role, Target | undefined>>): Record<Role, string | null> {
  const extract = roles.extract
  const chat = roles.chat ?? extract
  const schema = roles.schema ?? chat
  return {
    chat: chat?.id ?? null,
    schema: schema?.id ?? null,
    extract: extract?.id ?? null,
  }
}

// Apply the same restrictions at admission and immediately before the transport uses a key.
export function validateConfig({ providerId: provider, id: model, apiKey, baseUrl, contextTokens, maxTokens }: ModelConfig) {
  try {
    const input = spec.parse({ provider, model, apiKey, baseUrl: decodeURI(baseUrl) })
    if (destination(input) === baseUrl && Number.isSafeInteger(contextTokens) && Number.isSafeInteger(maxTokens) &&
        maxTokens > 0 && maxTokens < contextTokens) return
  } catch { /* Do not include rejected URL or credential data in errors. */ }
  throw Error('invalid_connection')
}

function targetFor(id: string, input: Spec, credential: Target['credential']): Target {
  const { provider, model } = input
  return { id, provider, model, baseUrl: destination(input, credential !== 'none'), credential,
    contextTokens: provider === 'openai-compatible' ? 32768 : 128000, maxTokens: 8192 }
}

// Reject extra fields and non-canonical destinations before exposing stored data or consulting the keyring.
function decode(row: Record<string, unknown>) {
  return storage(() => {
    const t = pinnedTarget.parse(JSON.parse(String(row.target)))
    const restored = targetFor(t.id, { ...t, baseUrl: decodeURI(t.baseUrl) }, t.credential)
    if (t.id !== row.id || !isDeepStrictEqual(t, restored)) throw Error('connection_changed')
    return t as Target
  })
}

export function connectionKeyringAccount(
  profile: string,
  target: { id: string; provider: string; baseUrl: string; model: string },
): string {
  const binding = createHash('sha256').update(JSON.stringify([profile, target.provider, target.baseUrl, target.model])).digest('hex')
  return 'model-connection/' + target.id + '/' + binding
}

/**
 * Deletes an OS keychain credential by its exact account identifier, throwing `keyring_unavailable`
 * if the OS keychain is locked or inaccessible so callers never silently orphan credentials.
 */
export async function deleteKeyringAccount(account: string, entry: Factory = nativeEntry): Promise<void> {
  try {
    const handle = await entry('FREE Desktop', account)
    await handle.deleteCredential()
  } catch {
    throw Error('keyring_unavailable')
  }
}

export class Connections {
  private readonly q: Queue
  private readonly profile: string
  private readonly entry: Factory
  readonly #session = new Map<string, { account: string; apiKey: string }>()
  readonly #loadedSecrets = new Map<string, string>()
  private tail = Promise.resolve()
  private codexAuthEpoch = 0

  getCodexAuthEpoch(): number {
    return this.codexAuthEpoch
  }

  bumpCodexAuthEpoch(): number {
    this.codexAuthEpoch += 1
    return this.codexAuthEpoch
  }

  constructor(q: Queue, profile: string, entry: Factory = nativeEntry) {
    if (typeof profile !== 'string' || !profile.trim()) throw Error('invalid_connection')
    this.q = q
    this.profile = createHash('sha256').update(profile).digest('hex')
    this.entry = entry
    this.write(() => q.db.exec(ddl))
  }

  private write<T>(fn: () => T) {
    return storage(() => this.q.write(fn))
  }

  private serial<T>(fn: () => Promise<T>) {
    const result = this.tail.then(fn)
    this.tail = result.then(() => {}, () => {})
    return result
  }

  private account(t: Target) {
    return connectionKeyringAccount(this.profile, t)
  }

  private async keyring<T>(t: Target, fn: (entry: Entry) => Promise<T>) {
    try { return await fn(await this.entry('FREE Desktop', this.account(t))) }
    catch { throw Error('keyring_unavailable') }
  }

  private stored(id: string) {
    if (!z.uuid().safeParse(id).success) throw Error('connection_missing')
    const row = storage(() => this.q.db.prepare('SELECT id,target,state FROM connection WHERE profile=? AND id=?').get(this.profile, id))
    if (!row) throw Error('connection_missing')
    return { target: decode(row), state: row.state }
  }

  private active(expected: Target) {
    const { target, state } = this.stored(expected.id)
    const session = this.#session.get(target.id)
    if (state !== 'active' || !isDeepStrictEqual(expected, target) ||
        session && (target.credential !== 'session' || session.account !== this.account(target))) throw Error('connection_changed')
    return target
  }

  async availability(): Promise<'available' | 'locked' | 'missing'> {
    try {
      // Read only a reserved, empty account. Never fetch a user's credential to populate the UI.
      const probe = await this.entry('FREE Desktop', 'availability/' + this.profile)
      await probe.getPassword()
      return 'available'
    } catch (error) {
      return /lock|denied|cancel|permission|interaction.*allow/i.test(String(error)) ? 'locked' : 'missing'
    }
  }

  list(): Target[] {
    return storage(() => this.q.db.prepare("SELECT id,target,state FROM connection WHERE profile=? AND state<>'forgotten' ORDER BY rowid").all(this.profile)).map(row => {
      const target = decode(row)
      if (row.state !== 'active') target.credential = 'forgotten'
      return target
    })
  }

  async add(input: Spec): Promise<Target> {
    const parsed = spec.safeParse(input)
    if (!parsed.success) throw Error('invalid_connection')
    const { apiKey, remember } = parsed.data
    const t = targetFor(randomUUID(), parsed.data, remember ? 'remembered' : apiKey ? 'session' : 'none')
    return this.serial(async () => {
      // Record the account before its password. A crash between stores leaves
      // a disabled reference that can still be removed, never an orphaned key.
      this.write(() => this.q.db.prepare('INSERT INTO connection VALUES (?,?,?,?)')
        .run(this.profile, t.id, JSON.stringify(t), remember ? 'pending' : 'active'))
      if (apiKey && remember) {
        await this.keyring(t, e => e.setPassword(apiKey))
        if (!this.write(() => this.q.db.prepare("UPDATE connection SET state='active' WHERE profile=? AND id=? AND state='pending'")
          .run(this.profile, t.id)).changes) throw Error('connection_changed')
        this.#loadedSecrets.set(t.id, apiKey)
      } else if (apiKey) this.#session.set(t.id, { account: this.account(t), apiKey })
      return t
    })
  }

  missingSessions(targets = this.list()) {
    return targets.filter(t => t.credential === 'session' && !this.#session.has(t.id)).map(t => t.id)
  }

  /** Read-only in-memory check against active session keys, loaded secrets, and auth URLs (never queries OS keychain). */
  containsActiveSecret(text: string): boolean {
    if (!text) return false
    if (containsAuthUrl(text)) return true
    for (const { apiKey } of this.#session.values()) {
      if (apiKey && text.includes(apiKey)) return true
    }
    for (const apiKey of this.#loadedSecrets.values()) {
      if (apiKey && text.includes(apiKey)) return true
    }
    return false
  }

  /**
   * Checks `texts` against all active session keys, auth URLs, AND reads active remembered keychain
   * secrets fresh from the OS keychain so post-restart or externally rotated remembered credentials
   * can never leak into chat, templates, or SQLite.
   * Fails CLOSED with `keyring_unavailable` if an active remembered connection exists and the OS keychain
   * cannot be read; skips only externally deleted/missing entries (`null`) and concurrently forgotten targets.
   */
  async containsAnySecretIn(texts: readonly string[]): Promise<boolean> {
    const nonEmpty = texts.filter(Boolean)
    if (!nonEmpty.length) return false
    if (nonEmpty.some(t => this.containsActiveSecret(t))) return true
    const remembered = this.list().filter(t => t.credential === 'remembered')
    if (!remembered.length) return false
    return this.serial(async () => {
      if (nonEmpty.some(t => this.containsActiveSecret(t))) return true
      for (const target of remembered) {
        let current: Target
        try { current = this.active(target) }
        catch { continue }
        if (current.credential !== 'remembered') continue
        // Intentionally propagate keyring_unavailable so secret screening fails closed.
        const apiKey = await this.keyring(current, e => e.getPassword())
        try { this.active(current) }
        catch { continue }
        if (!apiKey || !key.safeParse(apiKey).success) {
          this.#loadedSecrets.delete(current.id)
          continue
        }
        this.#loadedSecrets.set(current.id, apiKey)
        if (nonEmpty.some(t => t.includes(apiKey))) return true
      }
      return nonEmpty.some(t => this.containsActiveSecret(t))
    })
  }

  async containsAnySecret(text: string): Promise<boolean> {
    return this.containsAnySecretIn([text])
  }

  async reauthorize(expected: Target, apiKey: string): Promise<void> {
    if (!key.safeParse(apiKey).success) throw Error('invalid_connection')
    const pinned = { ...expected }
    return this.serial(async () => {
      const t = this.active(pinned)
      if (t.credential !== 'session' || this.#session.has(t.id)) throw Error('connection_changed')
      destination({ ...t, baseUrl: decodeURI(t.baseUrl), apiKey })
      this.#session.set(t.id, { account: this.account(t), apiKey })
    })
  }

  async forget(id: string) {
    return this.serial(async () => {
      const { target, state } = this.stored(id)
      if (state === 'forgotten') return
      const remembered = target.credential === 'remembered'
      this.write(() => {
        this.q.db.prepare('DELETE FROM assignment WHERE profile=? AND id=?').run(this.profile, id)
        this.q.db.prepare('UPDATE connection SET state=? WHERE profile=? AND id=?')
          .run(remembered ? 'revoked' : 'forgotten', this.profile, id)
      })
      this.#session.delete(target.id)
      this.#loadedSecrets.delete(target.id)
      if (remembered) {
        await this.keyring(target, e => e.deleteCredential())
        this.write(() => this.q.db.prepare("UPDATE connection SET state='forgotten' WHERE profile=? AND id=?").run(this.profile, id))
      }
    })
  }

  assign(ids: Partial<Record<Role, string | null>>) {
    const parsed = z.partialRecord(role, z.uuid().nullable()).safeParse(ids)
    if (!parsed.success) throw Error('invalid_connection')
    this.write(() => {
      for (const [name, id] of Object.entries(parsed.data)) {
        if (id === null) this.q.db.prepare('DELETE FROM assignment WHERE profile=? AND role=?').run(this.profile, name)
        else {
          if (this.stored(id).state !== 'active') throw Error('connection_changed')
          this.q.db.prepare('INSERT OR REPLACE INTO assignment VALUES (?,?,?)').run(this.profile, name, id)
        }
      }
    })
  }

  current(name: Role): Target | undefined {
    if (!role.safeParse(name).success) throw Error('invalid_connection')
    const row = storage(() => this.q.db.prepare('SELECT id FROM assignment WHERE profile=? AND role=?').get(this.profile, name))
    if (!row) return
    const { target, state } = this.stored(String(row.id))
    if (state === 'active') return target
  }

  effective(name: Role): Target | undefined {
    if (!role.safeParse(name).success) throw Error('invalid_connection')
    if (name === 'extract') return this.current('extract')
    if (name === 'chat') return this.current('chat') ?? this.current('extract')
    return this.current('schema') ?? this.current('chat') ?? this.current('extract')
  }

  effectiveRoles(): Record<Role, string | null> {
    return effectiveRolesOf({
      chat: this.current('chat'),
      schema: this.current('schema'),
      extract: this.current('extract'),
    })
  }

  /**
   * Synchronously builds a snapshot ModelConfig for an active target using already-loaded
   * in-memory session/remembered credentials and the live Codex auth epoch (never prompts keychain).
   */
  snapshotConfig(pinned: Target): ModelConfig | undefined {
    let target: Target
    try { target = this.active(pinned) }
    catch { return undefined }
    const { provider, baseUrl, model, credential, contextTokens, maxTokens } = target
    const base: ModelConfig = {
      providerId: provider,
      id: model,
      baseUrl,
      contextTokens,
      maxTokens,
      ...(provider === 'codex-cli' ? { codexAuthEpoch: this.codexAuthEpoch } : {}),
    }
    if (credential === 'none') return base
    const apiKey = credential === 'remembered'
      ? this.#loadedSecrets.get(target.id)
      : this.#session.get(target.id)?.apiKey
    return { ...base, ...(apiKey !== undefined ? { apiKey } : {}) }
  }

  async load(pinned: Target): Promise<ModelConfig> {
    const expected = { ...pinned }
    return this.serial(async () => {
      const target = this.active(expected)
      const { provider, baseUrl, model, credential, contextTokens, maxTokens } = target
      const config: ModelConfig = {
        providerId: provider,
        id: model,
        baseUrl,
        contextTokens,
        maxTokens,
        ...(provider === 'codex-cli' ? { codexAuthEpoch: this.codexAuthEpoch } : {}),
      }
      if (credential === 'none') return config
      const apiKey = credential === 'remembered' ? await this.keyring(target, e => e.getPassword()) : this.#session.get(target.id)?.apiKey
      if (!apiKey || !key.safeParse(apiKey).success) throw Error('credential_missing')
      this.active(target)
      if (credential === 'remembered') this.#loadedSecrets.set(target.id, apiKey)
      return { ...config, apiKey }
    })
  }
}
