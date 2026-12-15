import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { Queue } from './queue.ts'

const role = z.enum(['chat', 'schema', 'extract'])
const key = z.string().regex(/^[!-~]{1,4096}$/)
const spec = z.strictObject({
  provider: z.enum(['codex-cli', 'openai', 'openai-compatible']),
  model: z.string().regex(/^[\w][\w.:/+\-]{0,255}$/),
  baseUrl: z.string().max(2048).optional(), apiKey: key.optional(), remember: z.boolean().optional(),
})
export type Role = z.infer<typeof role>
export type Spec = z.infer<typeof spec>
export type ModelConfig = {
  providerId: Spec['provider']; id: string; baseUrl: string
  contextTokens: number; maxTokens: number; apiKey?: string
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

function destination({ provider, baseUrl, model, apiKey, remember }: Spec) {
  if (model.includes('://') || (remember && !apiKey) || (apiKey && model.includes(apiKey))) throw Error('invalid_connection')
  if (provider === 'codex-cli') {
    if (apiKey || (baseUrl !== undefined && baseUrl !== 'codex://local') || !/^[\w.:-]{1,122}$/.test(model)) throw Error('invalid_connection')
    return 'codex://local'
  }
  if (provider === 'openai') {
    if (!apiKey) throw Error('credential_missing')
    if (baseUrl !== undefined && !/^https:\/\/api\.openai\.com\/v1\/?$/.test(baseUrl)) throw Error('invalid_connection')
    return 'https://api.openai.com/v1'
  }
  if (!baseUrl || !/^https?:\/\/[^/]/i.test(baseUrl) || /[\s\p{Cc}\\?#@%]/u.test(baseUrl)) throw Error('invalid_connection')
  const url = URL.parse(baseUrl)
  if (!url || url.port === '0' || url.username || url.password) throw Error('invalid_connection')
  const loopback = /^(localhost|127(?:\.\d+){3}|\[::1\])$/.test(url.hostname)
  if (apiKey && ((!loopback && url.protocol === 'http:') || baseUrl.includes(apiKey) || url.href.includes(apiKey))) throw Error('invalid_connection')
  return url.href.replace(/\/chat\/completions\/?$/i, '').replace(/\/+$/, '')
}

export class Connections {
  private readonly q: Queue
  private readonly profile: string
  private readonly entry: Factory
  readonly #session = new Map<string, string>()
  private tail = Promise.resolve()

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
    const binding = createHash('sha256').update(JSON.stringify([this.profile, t.provider, t.baseUrl, t.model])).digest('hex')
    return 'model-connection/' + t.id + '/' + binding
  }

  private async keyring<T>(t: Target, fn: (entry: Entry) => Promise<T>) {
    try { return await fn(await this.entry('FREE Desktop', this.account(t))) }
    catch { throw Error('keyring_unavailable') }
  }

  private stored(id: string) {
    if (!z.uuid().safeParse(id).success) throw Error('connection_missing')
    const row = storage(() => this.q.db.prepare('SELECT target,state FROM connection WHERE profile=? AND id=?').get(this.profile, id))
    if (!row) throw Error('connection_missing')
    const target: Target = JSON.parse(String(row.target))
    if (target.id !== id) throw Error('connection_changed')
    return { target, state: row.state }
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
    return storage(() => this.q.db.prepare("SELECT target,state FROM connection WHERE profile=? AND state<>'forgotten' ORDER BY rowid").all(this.profile)).map(row => {
      const target: Target = JSON.parse(String(row.target))
      if (row.state !== 'active') target.credential = 'forgotten'
      return target
    })
  }

  async add(input: Spec): Promise<Target> {
    const parsed = spec.safeParse(input)
    if (!parsed.success) throw Error('invalid_connection')
    const { provider, model, apiKey, remember } = parsed.data
    const t: Target = {
      id: randomUUID(), provider, model, baseUrl: destination(parsed.data),
      credential: remember ? 'remembered' : apiKey ? 'session' : 'none',
      contextTokens: provider === 'openai-compatible' ? 32768 : 128000, maxTokens: 8192,
    }
    return this.serial(async () => {
      // Record the account before its password. A crash between stores leaves
      // a disabled reference that can still be removed, never an orphaned key.
      this.write(() => this.q.db.prepare('INSERT INTO connection VALUES (?,?,?,?)')
        .run(this.profile, t.id, JSON.stringify(t), remember ? 'pending' : 'active'))
      if (apiKey && remember) {
        await this.keyring(t, e => e.setPassword(apiKey))
        if (!this.write(() => this.q.db.prepare("UPDATE connection SET state='active' WHERE profile=? AND id=? AND state='pending'")
          .run(this.profile, t.id)).changes) throw Error('connection_changed')
      } else if (apiKey) this.#session.set(this.account(t), apiKey)
      return t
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
      this.#session.delete(this.account(target))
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

  async load(pinned: Target): Promise<ModelConfig> {
    const expected = { ...pinned }
    return this.serial(async () => {
      const { target, state } = this.stored(expected.id)
      if (state !== 'active' || !isDeepStrictEqual(expected, target)) throw Error('connection_changed')
      const { provider, baseUrl, model, credential, contextTokens, maxTokens } = target
      const config = { providerId: provider, id: model, baseUrl, contextTokens, maxTokens }
      if (credential === 'none') return config
      const apiKey = credential === 'remembered' ? await this.keyring(target, e => e.getPassword()) : this.#session.get(this.account(target))
      if (!apiKey || !key.safeParse(apiKey).success) throw Error('credential_missing')
      if (!isDeepStrictEqual(this.stored(target.id), { target, state })) throw Error('connection_changed')
      return { ...config, apiKey }
    })
  }
}
