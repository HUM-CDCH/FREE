import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  PROVIDER_KINDS,
  providerKindSchema,
  type ProviderDescriptor,
  type ProviderKind,
  type Route,
} from '../../studio/shared/modelConfig.contract.ts'
import type { Queue } from './queue.ts'

export { PROVIDER_KINDS, providerKindSchema, type ProviderDescriptor, type ProviderKind, type Route }

export const DESKTOP_PROVIDERS: readonly ProviderDescriptor[] = [
  {
    kind: 'ollama',
    label: 'Ollama',
    transport: 'http',
    defaultBaseUrl: 'http://127.0.0.1:11434',
    authentication: 'optional',
    supportsNuextract: false,
  },
  {
    kind: 'openai',
    label: 'OpenAI',
    transport: 'http',
    defaultBaseUrl: 'https://api.openai.com/v1',
    authentication: 'managed',
    supportsNuextract: false,
  },
  {
    kind: 'anthropic',
    label: 'Anthropic',
    transport: 'http',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    authentication: 'managed',
    supportsNuextract: false,
  },
  {
    kind: 'google',
    label: 'Google',
    transport: 'http',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    authentication: 'managed',
    supportsNuextract: false,
  },
  {
    kind: 'codex-cli',
    label: 'Codex CLI',
    transport: 'cli',
    defaultBaseUrl: null,
    authentication: 'external',
    supportsNuextract: false,
  },
  {
    kind: 'claude-code',
    label: 'Claude Code',
    transport: 'cli',
    defaultBaseUrl: null,
    authentication: 'external',
    supportsNuextract: false,
  },
  {
    kind: 'openai-compatible',
    label: 'OpenAI-compatible',
    transport: 'http',
    defaultBaseUrl: null,
    authentication: 'optional',
    supportsNuextract: false,
  },
  {
    kind: 'vllm',
    label: 'vLLM',
    transport: 'http',
    defaultBaseUrl: null,
    authentication: 'optional',
    supportsNuextract: true,
  },
] as const

export const PROVIDER_LABELS: Record<ProviderKind, string> = Object.fromEntries(
  DESKTOP_PROVIDERS.map(p => [p.kind, p.label]),
) as Record<ProviderKind, string>

export const FIXED_BASE_URLS: Partial<Record<ProviderKind, string>> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  google: 'https://generativelanguage.googleapis.com/v1beta',
}

export const CLI_BASE_URLS: Partial<Record<ProviderKind, string>> = {
  'codex-cli': 'codex://local',
  'claude-code': 'claude://local',
}

export const OLLAMA_DEFAULT_BASE_URL = 'http://127.0.0.1:11434'
export const CONNECTION_NAME_MAX_LENGTH = 200

export const ROUTE_ROLES = ['interaction', 'schemaSuggestion', 'fields', 'reasoning'] as const
export const routeRoleSchema = z.enum(ROUTE_ROLES)
export type RouteRole = z.infer<typeof routeRoleSchema>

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

export function isValidModelId(provider: ProviderKind, model: string): boolean {
  if (!model || typeof model !== 'string' || model.includes('://')) return false
  if (provider === 'google') {
    return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(model) && !model.includes('..')
  }
  if (provider === 'anthropic') {
    return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(model) && !model.includes('..')
  }
  if (provider === 'codex-cli' || provider === 'claude-code') {
    return /^[\w][\w.:-]{0,121}$/.test(model) && !model.includes('..')
  }
  return /^[\w][\w.:/+\-]{0,255}$/.test(model) && !/(?:^|\/)\.\.(?:\/|$)/.test(model)
}

export function resolveModelLimits(
  provider: ProviderKind,
  model: string,
): { contextTokens: number; maxTokens: number } {
  const m = model.toLowerCase()
  if (provider === 'google') {
    return { contextTokens: 1_048_576, maxTokens: 65_536 }
  }
  if (provider === 'anthropic' || provider === 'claude-code') {
    if (/^claude-3(?:[-.]5)?-/.test(m)) {
      return { contextTokens: 200_000, maxTokens: 8_192 }
    }
    return { contextTokens: 200_000, maxTokens: 64_000 }
  }
  if (provider === 'openai' || provider === 'codex-cli') {
    if (/(?:^|[-/])(?:gpt-5|gpt-4\.1|codex)/i.test(m)) {
      return { contextTokens: 400_000, maxTokens: 32_768 }
    }
    if (/(?:^|[-/])o[134](?:$|[-.])/i.test(m)) {
      return { contextTokens: 200_000, maxTokens: 32_768 }
    }
    return { contextTokens: 128_000, maxTokens: 16_384 }
  }
  // ollama, vllm, openai-compatible
  if (/(?:^|[-_/])32k(?:$|[-_/])/i.test(m)) {
    return { contextTokens: 32_768, maxTokens: 8_192 }
  }
  if (/(?:^|[-_/])256k(?:$|[-_/])/i.test(m)) {
    return { contextTokens: 256_000, maxTokens: 32_768 }
  }
  return { contextTokens: 128_000, maxTokens: 32_768 }
}

const spec = z.strictObject({
  provider: providerKindSchema,
  model: z.string().regex(/^[\w][\w.:/+\-]{0,255}$/),
  name: z.string().max(CONNECTION_NAME_MAX_LENGTH).optional(),
  baseUrl: z.string().max(2048).optional(),
  apiKey: key.optional(),
  remember: z.boolean().optional(),
})

export type Role = z.infer<typeof role>
export type Spec = z.infer<typeof spec>
export type CodexAccountPin = { fingerprint?: string }
export type ClaudeAccountPin = { fingerprint?: string }

export type ModelConfig = {
  providerId: ProviderKind
  id: string
  baseUrl: string
  contextTokens: number
  maxTokens: number
  apiKey?: string
  codexAuthEpoch?: number
  codexAccountPin?: CodexAccountPin
  claudeAuthEpoch?: number
  claudeAccountPin?: ClaudeAccountPin
}

export function sameModelConfig(a: ModelConfig, b: ModelConfig): boolean {
  return (
    a.providerId === b.providerId &&
    a.id === b.id &&
    a.baseUrl === b.baseUrl &&
    a.apiKey === b.apiKey &&
    a.contextTokens === b.contextTokens &&
    a.maxTokens === b.maxTokens &&
    a.codexAuthEpoch === b.codexAuthEpoch &&
    a.claudeAuthEpoch === b.claudeAuthEpoch
  )
}

export const pinnedTarget = z.strictObject({
  id: z.uuid(),
  provider: providerKindSchema,
  model: z.string().regex(/^[\w][\w.:/+\-]{0,255}$/),
  baseUrl: z.string().regex(/^(?:codex:\/\/local|claude:\/\/local|https?:\/\/[^\s@?#\\]+)$/),
  contextTokens: z.int().positive(),
  maxTokens: z.int().positive(),
  credential: z.enum(['none', 'session', 'remembered']),
})

export type Target = Omit<z.infer<typeof pinnedTarget>, 'credential'> & {
  credential: 'none' | 'session' | 'remembered' | 'forgotten'
}

export type KeyBinding = 'none' | 'v1-model' | 'v2'
export type ConnectionState = 'pending' | 'active' | 'revoked' | 'forgotten'

export type ConnectionRecord = {
  id: string
  name: string
  provider: ProviderKind
  baseUrl: string
  credential: 'none' | 'session' | 'remembered'
  keyBinding: KeyBinding
  legacyModel: string | null
  state: ConnectionState
}

export type RouteRecord = {
  role: RouteRole
  connectionId: string
  modelId: string
  contextTokens: number
  maxTokens: number
}

export type KeyState = {
  hasKey: boolean
  credential: 'none' | 'session' | 'remembered'
}

export type ApplyProviderConnectionInput = {
  id: string
  name: string
  provider: ProviderKind
  baseUrl: string | null
  hasKey: boolean
}

export type ApplyProviderKeyInput = {
  connectionId: string
  key: string
  remember?: boolean
}

export type ApplyProviderConfigInput = {
  connections: readonly ApplyProviderConnectionInput[]
  routes: Partial<Record<RouteRole, Route | null>>
  keys: readonly ApplyProviderKeyInput[]
  removedKeys: readonly string[]
}

export type ApplyProviderConfigResult = {
  connections: ConnectionRecord[]
  routes: Record<RouteRole, RouteRecord | null>
  changedConnectionIds: string[]
  removedConnectionIds: string[]
}

type Entry = {
  getPassword(): Promise<string | null | undefined>
  setPassword(value: string): Promise<void>
  deleteCredential(): Promise<boolean>
}
type Factory = (service: string, account: string) => Promise<Entry>
const nativeEntry: Factory = async (service, account) => {
  const { AsyncEntry } = await import('@napi-rs/keyring')
  // A Linux kernel keyring may be volatile. Only accept the persistent Secret Service.
  return new AsyncEntry(service, account, { linux: { store: 'secret-service' } })
}

export const ddl = `
CREATE TABLE IF NOT EXISTS connection(
  profile TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('ollama','openai','anthropic','google','codex-cli','claude-code','openai-compatible','vllm')),
  baseUrl TEXT NOT NULL,
  credential TEXT NOT NULL CHECK(credential IN ('none','session','remembered')),
  keyBinding TEXT NOT NULL CHECK(keyBinding IN ('none','v1-model','v2')),
  legacyModel TEXT,
  state TEXT NOT NULL CHECK(state IN ('pending','active','revoked','forgotten')),
  PRIMARY KEY(profile,id)
) STRICT;
CREATE TABLE IF NOT EXISTS route(
  profile TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('interaction','schemaSuggestion','fields','reasoning')),
  connectionId TEXT NOT NULL,
  modelId TEXT NOT NULL,
  contextTokens INTEGER NOT NULL CHECK(contextTokens>0),
  maxTokens INTEGER NOT NULL CHECK(maxTokens>0 AND maxTokens<contextTokens),
  PRIMARY KEY(profile,role),
  FOREIGN KEY(profile,connectionId) REFERENCES connection(profile,id)
) STRICT;`

function storage<T>(fn: () => T) {
  try { return fn() }
  catch { throw Error('invalid_connection') }
}

export function defaultConnectionName(provider: ProviderKind, model?: string | null): string {
  const label = PROVIDER_LABELS[provider] ?? provider
  const trimmedModel = typeof model === 'string' ? model.trim() : ''
  const raw = trimmedModel ? `${label} · ${trimmedModel}` : label
  return raw.slice(0, CONNECTION_NAME_MAX_LENGTH)
}

export function isFixedHostProvider(provider: ProviderKind): boolean {
  return provider === 'openai' || provider === 'anthropic' || provider === 'google'
}

export function isCliProvider(provider: ProviderKind): boolean {
  return provider === 'codex-cli' || provider === 'claude-code'
}

function httpDestination(
  provider: Exclude<ProviderKind, 'codex-cli' | 'claude-code'>,
  baseUrl: string | undefined,
  apiKey: string | undefined,
  withKey: boolean,
): string {
  const fixed = FIXED_BASE_URLS[provider]
  if (fixed) {
    if (!withKey) throw Error('credential_missing')
    if (
      (apiKey && fixed.includes(apiKey)) ||
      (baseUrl !== undefined && baseUrl !== '' && baseUrl !== fixed && baseUrl !== fixed + '/')
    ) {
      throw Error('invalid_connection')
    }
    return fixed
  }
  const effectiveBase = provider === 'ollama' && (!baseUrl || !baseUrl.trim()) ? OLLAMA_DEFAULT_BASE_URL : baseUrl
  if (!effectiveBase || !/^https?:\/\/[^/]/i.test(effectiveBase) || /[\s\p{Cc}\\?#@%]/u.test(effectiveBase)) {
    throw Error('invalid_connection')
  }
  const url = URL.parse(effectiveBase)
  if (!url || url.port === '0' || url.username || url.password) throw Error('invalid_connection')
  const loopback = /^(localhost|127(?:\.\d+){3}|\[::1\])$/.test(url.hostname)
  if (
    (withKey && !loopback && url.protocol === 'http:') ||
    (apiKey && (effectiveBase.includes(apiKey) || url.href.includes(apiKey)))
  ) {
    throw Error('invalid_connection')
  }
  const strippedPath =
    provider === 'ollama'
      ? url.pathname.replace(/\/+$/, '').replace(/(?:\/+api\/(?:chat|tags))+$/i, '')
      : url.pathname.replace(/\/+$/, '').replace(/(?:\/+chat\/completions)+$/i, '')
  const canonical = url.origin + strippedPath
  const normalizedHost = url.hostname.toLowerCase().replace(/\.+$/, '')
  if (
    normalizedHost === 'auth.openai.com' ||
    containsAuthUrl(effectiveBase) ||
    containsAuthUrl(url.href) ||
    containsAuthUrl(canonical)
  ) {
    throw Error('invalid_connection')
  }
  return canonical
}

export function connectionDestination(
  input: { provider: ProviderKind; baseUrl?: string | null; apiKey?: string },
  withKey = !!input.apiKey,
): string {
  const { provider, apiKey } = input
  const baseUrl = input.baseUrl ?? undefined
  const cliBase = CLI_BASE_URLS[provider]
  if (cliBase) {
    if (withKey || (baseUrl !== undefined && baseUrl !== '' && baseUrl !== cliBase)) {
      throw Error('invalid_connection')
    }
    return cliBase
  }
  return httpDestination(provider as Exclude<ProviderKind, 'codex-cli' | 'claude-code'>, baseUrl, apiKey, withKey)
}

export function destination(
  { provider, baseUrl, model, apiKey, remember }: Pick<Spec, 'provider' | 'baseUrl' | 'model' | 'apiKey' | 'remember'>,
  withKey = !!apiKey,
): string {
  if (!isValidModelId(provider, model) || (remember && !apiKey) || (apiKey && model.includes(apiKey))) {
    throw Error('invalid_connection')
  }
  return connectionDestination({ provider, baseUrl, apiKey }, withKey)
}

export function httpBaseUrl(input: { providerId: string; baseUrl?: string | null; apiKey?: string }): string {
  const { providerId, baseUrl, apiKey } = input
  const parsedProvider = providerKindSchema.safeParse(providerId)
  if (!parsedProvider.success || isCliProvider(parsedProvider.data)) throw Error('invalid_connection')
  if (baseUrl !== undefined && baseUrl !== null && (typeof baseUrl !== 'string' || baseUrl.length > 2048)) {
    throw Error('invalid_connection')
  }
  if (apiKey !== undefined && !key.safeParse(apiKey).success) throw Error('invalid_connection')
  return httpDestination(
    parsedProvider.data as Exclude<ProviderKind, 'codex-cli' | 'claude-code'>,
    baseUrl ?? undefined,
    apiKey,
    !!apiKey,
  )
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
    const parsedProvider = providerKindSchema.parse(provider)
    if (!isValidModelId(parsedProvider, model)) throw Error()
    if (apiKey !== undefined) key.parse(apiKey)
    const decodedBase = decodeURI(baseUrl)
    if (
      destination({ provider: parsedProvider, model, apiKey, baseUrl: decodedBase }, !!apiKey) === baseUrl &&
      Number.isSafeInteger(contextTokens) &&
      Number.isSafeInteger(maxTokens) &&
      maxTokens > 0 &&
      maxTokens < contextTokens
    ) {
      return
    }
  } catch { /* Do not include rejected URL or credential data in errors. */ }
  throw Error('invalid_connection')
}

function targetFor(
  id: string,
  input: Pick<Spec, 'provider' | 'baseUrl' | 'model' | 'apiKey' | 'remember'>,
  credential: Target['credential'],
  limits?: { contextTokens: number; maxTokens: number },
): Target {
  const { provider, model } = input
  const resolved = limits ?? resolveModelLimits(provider, model)
  return {
    id,
    provider,
    model,
    baseUrl: destination(input, credential !== 'none'),
    credential,
    contextTokens: resolved.contextTokens,
    maxTokens: resolved.maxTokens,
  }
}

/** Legacy v1-model keychain account derivation (bound to profile, provider, baseUrl, AND model). */
export function connectionKeyringAccount(
  profile: string,
  target: { id: string; provider: string; baseUrl: string; model: string },
): string {
  const binding = createHash('sha256')
    .update(JSON.stringify([profile, target.provider, target.baseUrl, target.model]))
    .digest('hex')
  return 'model-connection/' + target.id + '/' + binding
}

/** Connection-scoped v2 keychain account derivation (bound to profile, provider, and baseUrl; independent of model and name). */
export function connectionKeyringAccountV2(
  profile: string,
  target: { id: string; provider: string; baseUrl: string },
): string {
  const binding = createHash('sha256')
    .update(JSON.stringify([profile, target.provider, target.baseUrl]))
    .digest('hex')
  return 'model-connection-v2/' + target.id + '/' + binding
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

function normalizeConnectionName(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > CONNECTION_NAME_MAX_LENGTH || /[\p{Cc}]/u.test(trimmed)) {
    throw Error('invalid_connection')
  }
  return trimmed
}

function decodeConnectionRow(row: Record<string, unknown>): ConnectionRecord {
  return storage(() => {
    const id = z.uuid().parse(row.id)
    const name = normalizeConnectionName(String(row.name))
    const provider = providerKindSchema.parse(row.provider)
    const credential = z.enum(['none', 'session', 'remembered']).parse(row.credential)
    const keyBinding = z.enum(['none', 'v1-model', 'v2']).parse(row.keyBinding)
    const state = z.enum(['pending', 'active', 'revoked', 'forgotten']).parse(row.state)
    const legacyModel = row.legacyModel == null ? null : String(row.legacyModel)
    const baseUrl = String(row.baseUrl)
    if (state === 'active') {
      const canonical = connectionDestination({ provider, baseUrl: decodeURI(baseUrl) }, credential !== 'none')
      if (canonical !== baseUrl) throw Error('connection_changed')
    }
    return { id, name, provider, baseUrl, credential, keyBinding, legacyModel, state }
  })
}

function decodeRouteRow(row: Record<string, unknown>): RouteRecord {
  return storage(() => {
    const roleName = routeRoleSchema.parse(row.role)
    const connectionId = z.uuid().parse(row.connectionId)
    const modelId = String(row.modelId)
    const contextTokens = Number(row.contextTokens)
    const maxTokens = Number(row.maxTokens)
    if (!modelId || !Number.isSafeInteger(contextTokens) || !Number.isSafeInteger(maxTokens) || maxTokens <= 0 || maxTokens >= contextTokens) {
      throw Error('connection_changed')
    }
    return { role: roleName, connectionId, modelId, contextTokens, maxTokens }
  })
}

export class Connections {
  private readonly q: Queue
  private readonly profile: string
  private readonly entry: Factory
  readonly #session = new Map<string, { account: string; apiKey: string }>()
  readonly #loadedSecrets = new Map<string, string>()
  private tail = Promise.resolve()
  private codexAuthEpoch = 0
  private claudeAuthEpoch = 0

  getCodexAuthEpoch(): number {
    return this.codexAuthEpoch
  }

  bumpCodexAuthEpoch(): number {
    this.codexAuthEpoch += 1
    return this.codexAuthEpoch
  }

  getClaudeAuthEpoch(): number {
    return this.claudeAuthEpoch
  }

  bumpClaudeAuthEpoch(): number {
    this.claudeAuthEpoch += 1
    return this.claudeAuthEpoch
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

  private accountV2(conn: Pick<ConnectionRecord, 'id' | 'provider' | 'baseUrl'>): string {
    return connectionKeyringAccountV2(this.profile, conn)
  }

  private accountV1(conn: Pick<ConnectionRecord, 'id' | 'provider' | 'baseUrl'>, model: string): string {
    return connectionKeyringAccount(this.profile, { ...conn, model })
  }

  private async keyringByAccount<T>(account: string, fn: (entry: Entry) => Promise<T>) {
    try { return await fn(await this.entry('FREE Desktop', account)) }
    catch { throw Error('keyring_unavailable') }
  }

  private storedConnection(id: string): ConnectionRecord {
    if (!z.uuid().safeParse(id).success) throw Error('connection_missing')
    const row = storage(() =>
      this.q.db
        .prepare('SELECT id,name,provider,baseUrl,credential,keyBinding,legacyModel,state FROM connection WHERE profile=? AND id=?')
        .get(this.profile, id),
    )
    if (!row) throw Error('connection_missing')
    return decodeConnectionRow(row)
  }

  private routesForConnection(connectionId: string): RouteRecord[] {
    return storage(() =>
      this.q.db
        .prepare('SELECT role,connectionId,modelId,contextTokens,maxTokens FROM route WHERE profile=? AND connectionId=?')
        .all(this.profile, connectionId),
    ).map(decodeRouteRow)
  }

  private targetFromConnection(conn: ConnectionRecord, routeOverride?: RouteRecord): Target {
    const routes = routeOverride ? [routeOverride] : this.routesForConnection(conn.id)
    const primary = routeOverride ?? routes.find(r => r.role === 'fields') ?? routes[0]
    const model = primary?.modelId ?? conn.legacyModel ?? ''
    const limits = primary
      ? { contextTokens: primary.contextTokens, maxTokens: primary.maxTokens }
      : resolveModelLimits(conn.provider, model || 'default')
    return {
      id: conn.id,
      provider: conn.provider,
      model,
      baseUrl: conn.baseUrl,
      contextTokens: limits.contextTokens,
      maxTokens: limits.maxTokens,
      credential: conn.state === 'active' ? conn.credential : 'forgotten',
    }
  }

  private active(expected: Target): { conn: ConnectionRecord; target: Target } {
    if (!pinnedTarget.safeParse(expected).success) throw Error('connection_changed')
    const conn = this.storedConnection(expected.id)
    const session = this.#session.get(conn.id)
    if (
      conn.state !== 'active' ||
      conn.provider !== expected.provider ||
      conn.baseUrl !== expected.baseUrl ||
      conn.credential !== expected.credential ||
      !isValidModelId(conn.provider, expected.model) ||
      !Number.isSafeInteger(expected.contextTokens) ||
      !Number.isSafeInteger(expected.maxTokens) ||
      expected.maxTokens <= 0 ||
      expected.maxTokens >= expected.contextTokens ||
      (session && (conn.credential !== 'session' || session.account !== this.accountV2(conn)))
    ) {
      throw Error('connection_changed')
    }
    const routes = this.routesForConnection(conn.id)
    const matchingRoute = routes.find(
      r =>
        r.modelId === expected.model &&
        r.contextTokens === expected.contextTokens &&
        r.maxTokens === expected.maxTokens,
    )
    if (!matchingRoute) {
      if (conn.legacyModel !== null) {
        if (expected.model !== conn.legacyModel) throw Error('connection_changed')
        const defLimits = resolveModelLimits(conn.provider, conn.legacyModel)
        const v6Context = conn.provider === 'openai-compatible' ? 32768 : 128000
        const matchesDefault =
          expected.contextTokens === defLimits.contextTokens && expected.maxTokens === defLimits.maxTokens
        const matchesV6 =
          conn.keyBinding === 'v1-model' && expected.contextTokens === v6Context && expected.maxTokens === 8192
        const matchesAnyRouteModel = routes.some(
          r => r.modelId === expected.model && expected.maxTokens >= 64 && expected.maxTokens < expected.contextTokens,
        )
        if (!matchesDefault && !matchesV6 && !matchesAnyRouteModel) {
          throw Error('connection_changed')
        }
      } else {
        // Decoupled v7 connection: honor pinned token limits (e.g. paused jobs after route changes)
        // while rejecting forged/degenerate limits (< 64).
        if (expected.maxTokens < 64) throw Error('connection_changed')
      }
    }
    return { conn, target: { ...expected } }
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

  listConnections(): ConnectionRecord[] {
    return storage(() =>
      this.q.db
        .prepare("SELECT id,name,provider,baseUrl,credential,keyBinding,legacyModel,state FROM connection WHERE profile=? AND state='active' ORDER BY rowid")
        .all(this.profile),
    ).map(decodeConnectionRow)
  }

  private listNonForgottenConnections(): ConnectionRecord[] {
    return storage(() =>
      this.q.db
        .prepare("SELECT id,name,provider,baseUrl,credential,keyBinding,legacyModel,state FROM connection WHERE profile=? AND state<>'forgotten' ORDER BY rowid")
        .all(this.profile),
    ).map(decodeConnectionRow)
  }

  listRoutes(): Record<RouteRole, RouteRecord | null> {
    const out: Record<RouteRole, RouteRecord | null> = {
      interaction: null,
      schemaSuggestion: null,
      fields: null,
      reasoning: null,
    }
    const rows = storage(() =>
      this.q.db
        .prepare('SELECT role,connectionId,modelId,contextTokens,maxTokens FROM route WHERE profile=?')
        .all(this.profile),
    )
    for (const row of rows) {
      const r = decodeRouteRow(row)
      try {
        const conn = this.storedConnection(r.connectionId)
        if (conn.state === 'active') out[r.role] = r
      } catch { /* ignore stale route */ }
    }
    return out
  }

  keyStates(connections = this.listConnections()): Record<string, KeyState> {
    const states: Record<string, KeyState> = {}
    for (const conn of connections) {
      if (conn.state !== 'active' || conn.credential === 'none') {
        states[conn.id] = { hasKey: false, credential: 'none' }
      } else if (conn.credential === 'remembered') {
        states[conn.id] = { hasKey: true, credential: 'remembered' }
      } else {
        states[conn.id] = { hasKey: this.#session.has(conn.id), credential: 'session' }
      }
    }
    return states
  }

  list(): Target[] {
    return this.listNonForgottenConnections().map(conn => this.targetFromConnection(conn))
  }

  async add(input: Spec): Promise<Target> {
    const parsed = spec.safeParse(input)
    if (!parsed.success) throw Error('invalid_connection')
    const { apiKey, remember, provider, model } = parsed.data
    const credential: ConnectionRecord['credential'] = remember ? 'remembered' : apiKey ? 'session' : 'none'
    const t = targetFor(randomUUID(), parsed.data, credential)
    const name = normalizeConnectionName(parsed.data.name ?? defaultConnectionName(provider, model))
    if (containsAuthUrl(name) || (apiKey && name.includes(apiKey))) throw Error('invalid_connection')
    const keyBinding: KeyBinding = remember ? 'v2' : 'none'
    const conn: ConnectionRecord = {
      id: t.id,
      name,
      provider: t.provider,
      baseUrl: t.baseUrl,
      credential,
      keyBinding,
      legacyModel: model,
      state: remember ? 'pending' : 'active',
    }
    return this.serial(async () => {
      // Record the account before its password. A crash between stores leaves
      // a disabled reference that can still be removed, never an orphaned key.
      this.write(() =>
        this.q.db
          .prepare(
            'INSERT INTO connection(profile,id,name,provider,baseUrl,credential,keyBinding,legacyModel,state) VALUES(?,?,?,?,?,?,?,?,?)',
          )
          .run(this.profile, conn.id, conn.name, conn.provider, conn.baseUrl, conn.credential, conn.keyBinding, conn.legacyModel, conn.state),
      )
      if (apiKey && remember) {
        await this.keyringByAccount(this.accountV2(conn), e => e.setPassword(apiKey))
        if (
          !this.write(() =>
            this.q.db
              .prepare("UPDATE connection SET state='active' WHERE profile=? AND id=? AND state='pending'")
              .run(this.profile, conn.id),
          ).changes
        ) {
          throw Error('connection_changed')
        }
        this.#loadedSecrets.set(conn.id, apiKey)
      } else if (apiKey) {
        this.#session.set(conn.id, { account: this.accountV2(conn), apiKey })
      }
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
    const remembered = this.listConnections().filter(c => c.state === 'active' && c.credential === 'remembered')
    if (!remembered.length) return false
    return this.serial(async () => {
      if (nonEmpty.some(t => this.containsActiveSecret(t))) return true
      for (const conn of remembered) {
        let current: ConnectionRecord
        try {
          current = this.storedConnection(conn.id)
          if (current.state !== 'active' || current.credential !== 'remembered') continue
        } catch {
          continue
        }
        const apiKey = await this.readKeychainSecret(current)
        try {
          const check = this.storedConnection(current.id)
          if (check.state !== 'active' || check.credential !== 'remembered') continue
        } catch {
          continue
        }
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

  private async readKeychainSecret(conn: ConnectionRecord): Promise<string | null> {
    if (conn.keyBinding === 'v1-model' && conn.legacyModel) {
      const acctV1 = this.accountV1(conn, conn.legacyModel)
      const val = await this.keyringByAccount(acctV1, e => e.getPassword())
      return val ?? null
    }
    const acctV2 = this.accountV2(conn)
    const val = await this.keyringByAccount(acctV2, e => e.getPassword())
    return val ?? null
  }

  private async readAndMaybeRekeySecret(conn: ConnectionRecord): Promise<string> {
    if (conn.keyBinding === 'v1-model' && conn.legacyModel) {
      const acctV1 = this.accountV1(conn, conn.legacyModel)
      const apiKey = await this.keyringByAccount(acctV1, e => e.getPassword())
      if (!apiKey || !key.safeParse(apiKey).success) throw Error('credential_missing')
      // Lazy re-key from legacy v1-model account to connection-scoped v2 account on successful load.
      const acctV2 = this.accountV2(conn)
      try {
        await this.keyringByAccount(acctV2, e => e.setPassword(apiKey))
        this.write(() =>
          this.q.db
            .prepare("UPDATE connection SET keyBinding='v2' WHERE profile=? AND id=? AND state='active' AND keyBinding='v1-model'")
            .run(this.profile, conn.id),
        )
        await this.keyringByAccount(acctV1, e => e.deleteCredential()).catch(() => {})
      } catch {
        // Keep v1-model intact if lazy re-key cannot write yet; the loaded key is still valid.
      }
      return apiKey
    }
    const apiKey = await this.keyringByAccount(this.accountV2(conn), e => e.getPassword())
    if (!apiKey || !key.safeParse(apiKey).success) throw Error('credential_missing')
    return apiKey
  }

  private async deleteStoredKeychainCredentials(conn: ConnectionRecord): Promise<void> {
    if (conn.keyBinding === 'v1-model' && conn.legacyModel) {
      await this.keyringByAccount(this.accountV1(conn, conn.legacyModel), e => e.deleteCredential())
      // Also clean up any partial v2 entry if a previous re-key crashed mid-flight.
      await this.keyringByAccount(this.accountV2(conn), e => e.deleteCredential())
      return
    }
    await this.keyringByAccount(this.accountV2(conn), e => e.deleteCredential())
    if (conn.legacyModel) {
      await this.keyringByAccount(this.accountV1(conn, conn.legacyModel), e => e.deleteCredential())
    }
  }

  async reauthorize(expected: Target, apiKey: string): Promise<void> {
    if (!key.safeParse(apiKey).success) throw Error('invalid_connection')
    const pinned = { ...expected }
    return this.serial(async () => {
      const { conn, target } = this.active(pinned)
      if (conn.credential !== 'session' || this.#session.has(conn.id)) throw Error('connection_changed')
      destination({ ...target, baseUrl: decodeURI(target.baseUrl), apiKey })
      this.#session.set(conn.id, { account: this.accountV2(conn), apiKey })
    })
  }

  async forget(id: string) {
    return this.serial(async () => {
      const conn = this.storedConnection(id)
      if (conn.state === 'forgotten') return
      const remembered = conn.credential === 'remembered'
      this.write(() => {
        this.q.db.prepare('DELETE FROM route WHERE profile=? AND connectionId=?').run(this.profile, id)
        this.q.db
          .prepare('UPDATE connection SET state=? WHERE profile=? AND id=?')
          .run(remembered ? 'revoked' : 'forgotten', this.profile, id)
      })
      this.#session.delete(conn.id)
      this.#loadedSecrets.delete(conn.id)
      if (remembered) {
        await this.deleteStoredKeychainCredentials(conn)
        this.write(() =>
          this.q.db
            .prepare("UPDATE connection SET state='forgotten' WHERE profile=? AND id=?")
            .run(this.profile, id),
        )
      }
    })
  }

  assign(ids: Partial<Record<Role, string | null>>) {
    const parsed = z.partialRecord(role, z.uuid().nullable()).safeParse(ids)
    if (!parsed.success) throw Error('invalid_connection')
    this.write(() => {
      const setRole = (routeRole: RouteRole, connId: string | null) => {
        if (connId === null) {
          this.q.db.prepare('DELETE FROM route WHERE profile=? AND role=?').run(this.profile, routeRole)
          return
        }
        const conn = this.storedConnection(connId)
        if (conn.state !== 'active') throw Error('connection_changed')
        const existingTarget = this.targetFromConnection(conn)
        if (!existingTarget.model) throw Error('invalid_connection')
        this.q.db
          .prepare(
            'INSERT OR REPLACE INTO route(profile,role,connectionId,modelId,contextTokens,maxTokens) VALUES(?,?,?,?,?,?)',
          )
          .run(
            this.profile,
            routeRole,
            conn.id,
            existingTarget.model,
            existingTarget.contextTokens,
            existingTarget.maxTokens,
          )
      }
      if ('chat' in parsed.data) setRole('interaction', parsed.data.chat ?? null)
      if ('schema' in parsed.data) setRole('schemaSuggestion', parsed.data.schema ?? null)
      if ('extract' in parsed.data) {
        const extractId = parsed.data.extract ?? null
        setRole('fields', extractId)
        setRole('reasoning', extractId)
      }
    })
  }

  routeTarget(roleName: RouteRole): Target | undefined {
    if (!routeRoleSchema.safeParse(roleName).success) throw Error('invalid_connection')
    const row = storage(() =>
      this.q.db
        .prepare('SELECT role,connectionId,modelId,contextTokens,maxTokens FROM route WHERE profile=? AND role=?')
        .get(this.profile, roleName),
    )
    if (!row) return
    const route = decodeRouteRow(row)
    const conn = this.storedConnection(route.connectionId)
    if (conn.state !== 'active') return
    return this.targetFromConnection(conn, route)
  }

  effectiveRouteTarget(roleName: RouteRole): Target | undefined {
    if (!routeRoleSchema.safeParse(roleName).success) throw Error('invalid_connection')
    if (roleName === 'fields') return this.routeTarget('fields')
    if (roleName === 'reasoning') return this.routeTarget('reasoning') ?? this.routeTarget('fields')
    if (roleName === 'interaction') return this.routeTarget('interaction') ?? this.routeTarget('fields')
    return this.routeTarget('schemaSuggestion') ?? this.routeTarget('interaction') ?? this.routeTarget('fields')
  }

  current(name: Role): Target | undefined {
    if (!role.safeParse(name).success) throw Error('invalid_connection')
    if (name === 'extract') return this.routeTarget('fields')
    if (name === 'chat') return this.routeTarget('interaction')
    return this.routeTarget('schemaSuggestion')
  }

  effective(name: Role): Target | undefined {
    if (!role.safeParse(name).success) throw Error('invalid_connection')
    if (name === 'extract') return this.effectiveRouteTarget('fields')
    if (name === 'chat') return this.effectiveRouteTarget('interaction')
    return this.effectiveRouteTarget('schemaSuggestion')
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
   * in-memory session/remembered credentials and the live provider auth epoch (never prompts keychain).
   */
  snapshotConfig(pinned: Target): ModelConfig | undefined {
    let conn: ConnectionRecord
    let target: Target
    try {
      const resolved = this.active(pinned)
      conn = resolved.conn
      target = resolved.target
    } catch {
      return undefined
    }
    const { provider, baseUrl, model, credential, contextTokens, maxTokens } = target
    const base: ModelConfig = {
      providerId: provider,
      id: model,
      baseUrl,
      contextTokens,
      maxTokens,
      ...(provider === 'codex-cli' ? { codexAuthEpoch: this.codexAuthEpoch } : {}),
      ...(provider === 'claude-code' ? { claudeAuthEpoch: this.claudeAuthEpoch } : {}),
    }
    if (credential === 'none') return base
    const apiKey =
      credential === 'remembered'
        ? this.#loadedSecrets.get(conn.id)
        : this.#session.get(conn.id)?.apiKey
    return { ...base, ...(apiKey !== undefined ? { apiKey } : {}) }
  }

  async load(pinned: Target): Promise<ModelConfig> {
    const expected = { ...pinned }
    return this.serial(async () => {
      const { conn, target } = this.active(expected)
      const { provider, baseUrl, model, credential, contextTokens, maxTokens } = target
      const config: ModelConfig = {
        providerId: provider,
        id: model,
        baseUrl,
        contextTokens,
        maxTokens,
        ...(provider === 'codex-cli' ? { codexAuthEpoch: this.codexAuthEpoch } : {}),
        ...(provider === 'claude-code' ? { claudeAuthEpoch: this.claudeAuthEpoch } : {}),
      }
      if (credential === 'none') return config
      const apiKey =
        credential === 'remembered'
          ? await this.readAndMaybeRekeySecret(conn)
          : this.#session.get(conn.id)?.apiKey
      if (!apiKey || !key.safeParse(apiKey).success) throw Error('credential_missing')
      this.active(target)
      if (credential === 'remembered') this.#loadedSecrets.set(conn.id, apiKey)
      return { ...config, apiKey }
    })
  }

  /**
   * Loads the secret for an active connection ID without requiring a specific model ID,
   * used by non-billable `providerConfigProbe` when `useStoredKey: true` so keys never return to the renderer.
   */
  async loadConnectionSecret(connectionId: string): Promise<{ connection: ConnectionRecord; apiKey?: string }> {
    return this.serial(async () => {
      const conn = this.storedConnection(connectionId)
      if (conn.state !== 'active') throw Error('connection_changed')
      if (conn.credential === 'none') return { connection: conn }
      const apiKey =
        conn.credential === 'remembered'
          ? await this.readAndMaybeRekeySecret(conn)
          : this.#session.get(conn.id)?.apiKey
      if (!apiKey || !key.safeParse(apiKey).success) throw Error('credential_missing')
      if (conn.credential === 'remembered') this.#loadedSecrets.set(conn.id, apiKey)
      return { connection: conn, apiKey }
    })
  }

  /**
   * Atomically applies a full ProviderConfigPage document (`connections`, `routes`, `keys`, `removedKeys`):
   * - Enforces Desktop URL, model, secret, and fixed-host rules.
   * - Renaming is free (preserves stored credentials and pins).
   * - Provider change on an existing ID is refused (`invalid_connection`).
   * - Base URL change drops any previous credential unless a fresh key is provided for the new host.
   * - Writes new/updated remembered keys via pending->active OS keychain discipline.
   * - Deletes removed/revoked remembered credentials from OS keychain.
   */
  async applyProviderConfig(input: ApplyProviderConfigInput): Promise<ApplyProviderConfigResult> {
    return this.serial(async () => {
      const existingAll = this.listConnections()
      const existingById = new Map(existingAll.map(c => [c.id, c]))
      const typedKeysById = new Map<string, { apiKey: string; remember: boolean }>()
      for (const entry of input.keys) {
        if (!z.uuid().safeParse(entry.connectionId).success) throw Error('invalid_connection')
        if (!key.safeParse(entry.key).success) throw Error('invalid_connection')
        if (containsAuthUrl(entry.key)) throw Error('invalid_connection')
        typedKeysById.set(entry.connectionId, { apiKey: entry.key, remember: Boolean(entry.remember) })
      }
      const removedKeySet = new Set(input.removedKeys)
      const submittedIds = new Set<string>()

      // Pre-validate every submitted connection and collect all names/secrets for cross-screening.
      type PlannedConn = {
        id: string
        name: string
        provider: ProviderKind
        baseUrl: string
        credential: 'none' | 'session' | 'remembered'
        keyBinding: KeyBinding
        legacyModel: string | null
        existing?: ConnectionRecord
        baseUrlChanged: boolean
        newKey?: { apiKey: string; remember: boolean }
        dropExistingKey: boolean
      }
      const planned: PlannedConn[] = []
      for (const item of input.connections) {
        if (!z.uuid().safeParse(item.id).success) throw Error('invalid_connection')
        if (submittedIds.has(item.id)) throw Error('invalid_connection')
        submittedIds.add(item.id)
        const name = normalizeConnectionName(item.name)
        if (containsAuthUrl(name)) throw Error('secret_in_message')
        const existing = existingById.get(item.id)
        if (existing && existing.provider !== item.provider) {
          // Provider change requires a new connection.
          throw Error('invalid_connection')
        }
        const typed = typedKeysById.get(item.id)
        const explicitlyRemoved = removedKeySet.has(item.id)
        if (isCliProvider(item.provider)) {
          if (item.hasKey || typed) throw Error('invalid_connection')
        } else if (isFixedHostProvider(item.provider)) {
          if (!item.hasKey) throw Error('credential_missing')
        }
        const canonicalBase = connectionDestination(
          { provider: item.provider, baseUrl: item.baseUrl, apiKey: typed?.apiKey },
          item.hasKey,
        )
        const baseUrlChanged = Boolean(existing && existing.baseUrl !== canonicalBase)

        let credential: 'none' | 'session' | 'remembered'
        let keyBinding: KeyBinding
        let dropExistingKey = false
        let newKey: { apiKey: string; remember: boolean } | undefined

        if (!item.hasKey) {
          credential = 'none'
          keyBinding = 'none'
          dropExistingKey = Boolean(existing && existing.credential !== 'none')
        } else if (typed) {
          credential = typed.remember ? 'remembered' : 'session'
          keyBinding = typed.remember ? 'v2' : 'none'
          newKey = typed
          dropExistingKey = Boolean(
            existing &&
            existing.credential === 'remembered' &&
            (baseUrlChanged || !typed.remember || existing.keyBinding === 'v1-model'),
          )
        } else {
          // Keeps existing remembered credential ONLY when active, not explicitly removed,
          // and baseUrl did not change. Otherwise stores as 'session' (key needed unless already
          // held in memory for this session and neither removed nor rebased).
          if (
            existing &&
            existing.state === 'active' &&
            existing.credential === 'remembered' &&
            !explicitlyRemoved &&
            !baseUrlChanged
          ) {
            credential = 'remembered'
            keyBinding = existing.keyBinding
          } else {
            credential = 'session'
            keyBinding = 'none'
            dropExistingKey = Boolean(
              existing && (explicitlyRemoved || baseUrlChanged || existing.credential === 'remembered'),
            )
          }
        }

        // Screen connection name against typed keys and active in-memory secrets.
        if (typed && name.includes(typed.apiKey)) throw Error('secret_in_message')
        if (this.containsActiveSecret(name)) throw Error('secret_in_message')

        planned.push({
          id: item.id,
          name,
          provider: item.provider,
          baseUrl: canonicalBase,
          credential,
          keyBinding,
          legacyModel: baseUrlChanged ? null : (existing?.legacyModel ?? null),
          existing,
          baseUrlChanged,
          newKey,
          dropExistingKey,
        })
      }

      // Cross-screen every connection name against every typed key in the batch.
      for (const p of planned) {
        for (const { apiKey } of typedKeysById.values()) {
          if (p.name.includes(apiKey)) throw Error('secret_in_message')
        }
      }

      // Validate routes before touching keychain or SQLite.
      const plannedById = new Map(planned.map(p => [p.id, p]))
      const plannedRoutes: RouteRecord[] = []
      for (const roleName of ROUTE_ROLES) {
        const routeSpec = input.routes[roleName]
        if (!routeSpec) continue
        const conn = plannedById.get(routeSpec.connectionId)
        if (!conn) throw Error('connection_missing')
        if (!isValidModelId(conn.provider, routeSpec.modelId)) throw Error('invalid_connection')
        const typed = typedKeysById.get(conn.id)
        if (typed && routeSpec.modelId.includes(typed.apiKey)) throw Error('secret_in_message')
        if (this.containsActiveSecret(routeSpec.modelId)) throw Error('secret_in_message')
        const limits = resolveModelLimits(conn.provider, routeSpec.modelId)
        plannedRoutes.push({
          role: roleName,
          connectionId: conn.id,
          modelId: routeSpec.modelId,
          contextTokens: limits.contextTokens,
          maxTokens: limits.maxTokens,
        })
      }

      // Identify removed connections (present in DB, absent in submitted list).
      const removedConns = existingAll.filter(c => !submittedIds.has(c.id))
      const changedConnectionIds: string[] = []
      const removedConnectionIds = removedConns.map(c => c.id)

      // Phase 1: Stage any new remembered connections as 'pending' in SQLite before touching keychain.
      const pendingNewRemembered = planned.filter(p => !p.existing && p.newKey?.remember)
      if (pendingNewRemembered.length > 0) {
        this.write(() => {
          const insert = this.q.db.prepare(`
            INSERT INTO connection(profile,id,name,provider,baseUrl,credential,keyBinding,legacyModel,state)
            VALUES(?,?,?,?,?,?,?,?,'pending')
            ON CONFLICT(profile,id) DO UPDATE SET
              name=excluded.name,
              provider=excluded.provider,
              baseUrl=excluded.baseUrl,
              credential=excluded.credential,
              keyBinding=excluded.keyBinding,
              legacyModel=excluded.legacyModel,
              state='pending'
            WHERE state='pending'
          `)
          for (const p of pendingNewRemembered) {
            insert.run(this.profile, p.id, p.name, p.provider, p.baseUrl, 'remembered', 'v2', p.legacyModel)
          }
        })
      }

      // Phase 2: Write all new/updated remembered keys into OS keychain (before updating SQLite to active),
      // and remove obsolete remembered keys for updated connections (e.g. URL change or switching off remember)
      // so a locked keychain fails closed before SQLite drops the reference.
      for (const p of planned) {
        if (p.newKey?.remember) {
          const acct = this.accountV2({ id: p.id, provider: p.provider, baseUrl: p.baseUrl })
          await this.keyringByAccount(acct, e => e.setPassword(p.newKey!.apiKey))
        }
        if (p.dropExistingKey && p.existing && p.existing.credential === 'remembered') {
          if (p.existing.baseUrl !== p.baseUrl || !p.newKey?.remember) {
            await this.deleteStoredKeychainCredentials(p.existing)
          } else if (p.existing.keyBinding === 'v1-model' && p.existing.legacyModel) {
            await this.keyringByAccount(this.accountV1(p.existing, p.existing.legacyModel), e => e.deleteCredential()).catch(() => {})
          }
        }
      }

      // Phase 3: Commit SQLite connection + route updates atomically in one transaction.
      this.write(() => {
        // Clear routes first so removed connections never hit FK constraint.
        this.q.db.prepare('DELETE FROM route WHERE profile=?').run(this.profile)

        for (const removed of removedConns) {
          this.q.db
            .prepare('UPDATE connection SET state=? WHERE profile=? AND id=?')
            .run(removed.credential === 'remembered' ? 'revoked' : 'forgotten', this.profile, removed.id)
        }

        const upsert = this.q.db.prepare(`
          INSERT INTO connection(profile,id,name,provider,baseUrl,credential,keyBinding,legacyModel,state)
          VALUES(?,?,?,?,?,?,?,?,'active')
          ON CONFLICT(profile,id) DO UPDATE SET
            name=excluded.name,
            baseUrl=excluded.baseUrl,
            credential=excluded.credential,
            keyBinding=excluded.keyBinding,
            legacyModel=excluded.legacyModel,
            state='active'
        `)
        for (const p of planned) {
          upsert.run(
            this.profile,
            p.id,
            p.name,
            p.provider,
            p.baseUrl,
            p.credential,
            p.keyBinding,
            p.legacyModel,
          )
          if (
            p.existing &&
            (p.baseUrlChanged ||
              p.existing.credential !== p.credential ||
              p.newKey !== undefined ||
              p.dropExistingKey)
          ) {
            changedConnectionIds.push(p.id)
          }
        }

        const insertRoute = this.q.db.prepare(
          'INSERT INTO route(profile,role,connectionId,modelId,contextTokens,maxTokens) VALUES(?,?,?,?,?,?)',
        )
        for (const r of plannedRoutes) {
          insertRoute.run(this.profile, r.role, r.connectionId, r.modelId, r.contextTokens, r.maxTokens)
        }
      })

      // Phase 4: Update in-memory session/loaded secrets and delete removed connections' keychain credentials.
      for (const p of planned) {
        if (p.newKey) {
          if (p.newKey.remember) {
            this.#session.delete(p.id)
            this.#loadedSecrets.set(p.id, p.newKey.apiKey)
          } else {
            this.#loadedSecrets.delete(p.id)
            this.#session.set(p.id, {
              account: this.accountV2({ id: p.id, provider: p.provider, baseUrl: p.baseUrl }),
              apiKey: p.newKey.apiKey,
            })
          }
        } else if (p.credential === 'none' || p.dropExistingKey) {
          this.#session.delete(p.id)
          this.#loadedSecrets.delete(p.id)
        }
      }

      for (const removed of removedConns) {
        this.#session.delete(removed.id)
        this.#loadedSecrets.delete(removed.id)
        if (removed.credential === 'remembered') {
          await this.deleteStoredKeychainCredentials(removed)
          this.write(() =>
            this.q.db
              .prepare("UPDATE connection SET state='forgotten' WHERE profile=? AND id=?")
              .run(this.profile, removed.id),
          )
        }
      }

      return {
        connections: this.listConnections(),
        routes: this.listRoutes(),
        changedConnectionIds,
        removedConnectionIds,
      }
    })
  }
}
