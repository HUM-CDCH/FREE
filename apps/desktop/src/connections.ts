import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  PROVIDER_KINDS,
  providerKindSchema,
  usesNuextractProtocol,
  type ProviderDescriptor,
  type ProviderKind,
  type Route,
} from '../../studio/shared/modelConfig.contract.ts'
import { isCliProvider, PROVIDER_LABELS, providerDescriptors, supportsReasoning, type HttpProviderKind } from '../../studio/shared/providerCatalog.ts'
import type { Queue } from './queue.ts'
import {
  PROVIDER_CLI_BASE_URLS,
  PROVIDER_FIXED_BASE_URLS,
  PROVIDER_OLLAMA_DEFAULT_BASE_URL,
  canonicalizeProviderBaseUrl,
  canonicalizeStoredBaseUrlForCompat,
  isLoopbackHttpUrl,
  sameCompatBaseUrl,
} from './provider-url.ts'
export { PROVIDERS as DESKTOP_PROVIDERS } from '../../studio/shared/providerCatalog.ts'
export { isCliProvider, PROVIDER_LABELS, sameCompatBaseUrl }

export { PROVIDER_KINDS, providerKindSchema, type ProviderDescriptor, type ProviderKind, type Route }

export const FIXED_BASE_URLS: Partial<Record<ProviderKind, string>> = PROVIDER_FIXED_BASE_URLS as Partial<
  Record<ProviderKind, string>
>

export const CLI_BASE_URLS: Partial<Record<ProviderKind, string>> = PROVIDER_CLI_BASE_URLS as Partial<
  Record<ProviderKind, string>
>

export const OLLAMA_DEFAULT_BASE_URL = PROVIDER_OLLAMA_DEFAULT_BASE_URL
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
  if (isCliProvider(provider)) {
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
export type ClaudeAccountPin = { fingerprint?: string; verifySync?: () => void }

export type ModelConfig = {
  /** Internal selection pin. Never saved on a connection or applied to new probes. */
  legacyNuExtract?: true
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
  /**
   * P4R7-2: Synchronous pre-dispatch verification hook invoked with ZERO intervening awaits
   * immediately before every HTTP fetch (initial dispatch AND retries) so a queued Forget
   * or rotation can never slip between an async keychain read and the outbound HTTP request.
   */
  verifyBeforeDispatchSync?: () => void
}

export function nativeFieldProtocol(config: ModelConfig) {
  return !config.legacyNuExtract && usesNuextractProtocol(providerDescriptors[config.providerId], config.id)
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

/** Non-secret cryptographic fingerprint binding a live ModelConfig's destination, limits, and credential identity. */
export function credentialFingerprint(config: ModelConfig): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        config.providerId,
        config.id,
        config.baseUrl,
        config.contextTokens,
        config.maxTokens,
        config.apiKey ?? null,
        config.codexAuthEpoch ?? null,
        config.claudeAuthEpoch ?? null,
      ]),
    )
    .digest('hex')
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

/**
 * Decodes a historical target stored in SQLite `selection.inputs`, normalizing legacy
 * `provider: 'codex'` to `'codex-cli'` (and defaulting empty codex baseUrl to `'codex://local'`)
 * without mutating persisted SQLite bytes (P4-12).
 */
export function normalizeLegacyTarget(raw: unknown): Target | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const normalized =
    rec.provider === 'codex'
      ? {
          ...rec,
          provider: 'codex-cli',
          baseUrl: typeof rec.baseUrl === 'string' && rec.baseUrl ? rec.baseUrl : 'codex://local',
        }
      : rec
  const parsed = pinnedTarget.strip().safeParse(normalized)
  return parsed.success ? parsed.data : undefined
}

export function sameCompatTarget(a: Target | undefined, b: Target | undefined): boolean {
  if (!a || !b) return false
  return (
    a.id === b.id &&
    a.provider === b.provider &&
    sameCompatBaseUrl(a.provider, a.baseUrl, b.baseUrl) &&
    a.model === b.model &&
    a.contextTokens === b.contextTokens &&
    a.maxTokens === b.maxTokens &&
    a.credential === b.credential
  )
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
  /** Mandatory optimistic-concurrency revision checked inside the serialized Apply transaction (P4R4-3, P4R5-6). */
  expectedConfigRevision: number
  /** Optional pre-staging validation invoked with the finalized planned routes before touching keychain/SQLite (P4R3-14). */
  validatePlannedRoutes?: (routes: Readonly<Partial<Record<RouteRole, RouteRecord>>>) => void
  /** Optional callback executed INSIDE the single atomic SQLite activation transaction (P4R2-9). */
  onCommitInTx?: () => void
}

export type ApplyProviderConfigResult = {
  connections: ConnectionRecord[]
  routes: Record<RouteRole, RouteRecord | null>
  changedConnectionIds: string[]
  removedConnectionIds: string[]
  changedRouteRoles: RouteRole[]
  configRevision: number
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

export function assertReasoningTarget(target: Pick<Target, 'provider' | 'model'>) {
  if (!supportsReasoning(target.provider, target.model)) throw Error('reasoning_model_required')
}

const PASSTHROUGH_STORAGE_ERRORS = new Set([
  'reasoning_model_required',
  'invalid_connection',
  'connection_changed',
  'connection_missing',
  'credential_missing',
  'keyring_unavailable',
  'secret_in_message',
  'selection_invalid',
  'config_conflict',
  'invalid_request',
])

function storage<T>(fn: () => T) {
  try { return fn() }
  catch (error) {
    if (error instanceof Error && PASSTHROUGH_STORAGE_ERRORS.has(error.message)) throw error
    throw Error('invalid_connection')
  }
}

export function defaultConnectionName(provider: ProviderKind, model?: string | null): string {
  const label = PROVIDER_LABELS[provider] ?? provider
  const trimmedModel = typeof model === 'string' ? model.trim() : ''
  const raw = trimmedModel ? `${label} · ${trimmedModel}` : label
  return raw.slice(0, CONNECTION_NAME_MAX_LENGTH)
}

export function isFixedHostProvider(provider: ProviderKind): boolean {
  return Object.hasOwn(FIXED_BASE_URLS, provider)
}

function httpDestination(
  provider: HttpProviderKind,
  baseUrl: string | undefined,
  apiKey: string | undefined,
  withKey: boolean,
): string {
  const fixed = FIXED_BASE_URLS[provider]
  if (fixed) {
    if (!withKey) throw Error('credential_missing')
    const canonRes = canonicalizeProviderBaseUrl(provider, baseUrl)
    if (!canonRes.ok || (apiKey && (fixed.includes(apiKey) || canonRes.baseUrl.includes(apiKey)))) {
      throw Error('invalid_connection')
    }
    return canonRes.baseUrl
  }
  const effectiveBase = provider === 'ollama' && (!baseUrl || !baseUrl.trim()) ? OLLAMA_DEFAULT_BASE_URL : baseUrl
  const canonRes = canonicalizeProviderBaseUrl(provider, effectiveBase)
  if (!canonRes.ok) throw Error('invalid_connection')
  const canonical = canonRes.baseUrl
  if (withKey && !isLoopbackHttpUrl(canonical) && canonical.startsWith('http:')) {
    throw Error('invalid_connection')
  }
  // P4R4-5: Screen the submitted apiKey against BOTH the raw input AND the final canonicalized URL
  // (e.g. gate%2Dway -> gate-way) so canonicalization can never materialize a plaintext credential in SQLite.
  if (apiKey && ((effectiveBase && effectiveBase.includes(apiKey)) || canonical.includes(apiKey))) {
    throw Error('invalid_connection')
  }
  if (
    (effectiveBase && containsAuthUrl(effectiveBase)) ||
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
  if (isCliProvider(provider)) {
    const cliBase = CLI_BASE_URLS[provider]!
    if (withKey || (baseUrl !== undefined && baseUrl !== '' && baseUrl !== cliBase)) {
      throw Error('invalid_connection')
    }
    return cliBase
  }
  return httpDestination(provider, baseUrl, apiKey, withKey)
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
    parsedProvider.data,
    baseUrl ?? undefined,
    apiKey,
    !!apiKey,
  )
}

export function effectiveRolesOf(roles: Partial<Record<Role, Target | undefined>>): Record<Role, string | null> {
  const extract = roles.extract
  const chat = roles.chat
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
    if (
      destination({ provider: parsedProvider, model, apiKey, baseUrl }, !!apiKey) === baseUrl &&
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

/** Connection-scoped v2 keychain account derivation (bound to profile, provider, and baseUrl; optionally generation-scoped for atomic staged replacements). */
export function connectionKeyringAccountV2(
  profile: string,
  target: { id: string; provider: string; baseUrl: string },
  generation?: string | null,
): string {
  const binding = createHash('sha256')
    .update(JSON.stringify([profile, target.provider, target.baseUrl]))
    .digest('hex')
  const suffix = typeof generation === 'string' && generation.length > 0 ? '/' + generation : ''
  return 'model-connection-v2/' + target.id + '/' + binding + suffix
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
    let resolvedBaseUrl = baseUrl
    if (state === 'active') {
      const canonical = connectionDestination({ provider, baseUrl }, credential !== 'none')
      if (canonical !== baseUrl) {
        // P4R3-10 + P4R4-10: Accommodate previously persisted rows whose baseUrl differs ONLY in
        // RFC 3986 percent-encoding normalization + provider-specific suffix stripping (e.g.
        // %c3%a9 vs %C3%A9, %2D vs '-', or /gateway/%63hat/completions -> /gateway), while still
        // rejecting any tampered host, scheme, path, or disallowed escape.
        const compat = canonicalizeStoredBaseUrlForCompat(provider, baseUrl)
        if (compat !== canonical) {
          throw Error('connection_changed')
        }
        resolvedBaseUrl = canonical
      }
    }
    return { id, name, provider, baseUrl: resolvedBaseUrl, credential, keyBinding, legacyModel, state }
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

export type KeychainPersistenceCheck = () => Promise<'available' | 'locked' | 'missing'>

export class Connections {
  private readonly q: Queue
  private readonly profile: string
  private readonly entry: Factory
  private readonly checkKeychainPersistence?: KeychainPersistenceCheck
  readonly #session = new Map<string, { account: string; apiKey: string }>()
  readonly #loadedSecrets = new Map<string, string>()
  readonly #rememberedFingerprints = new Map<string, string>()
  private readonly externalCredentialListeners = new Set<(connectionId: string) => void>()
  private tail = Promise.resolve()
  private codexAuthEpoch = 0
  private claudeAuthEpoch = 0
  private fallbackConfigRevision = 0
  private readonly credGens = new Map<string, number>()

  credentialGeneration(connectionId: string): number {
    return this.credGens.get(connectionId) ?? 0
  }

  knownRememberedFingerprint(connectionId: string): string | undefined {
    return this.#rememberedFingerprints.get(connectionId)
  }

  onExternalCredentialChange(listener: (connectionId: string) => void): () => void {
    this.externalCredentialListeners.add(listener)
    return () => {
      this.externalCredentialListeners.delete(listener)
    }
  }

  private secretFingerprint(apiKey: string): string {
    return createHash('sha256').update(apiKey).digest('hex')
  }

  private recordIntentionalRememberedSecret(connectionId: string, apiKey: string | null): void {
    if (apiKey !== null) {
      this.#rememberedFingerprints.set(connectionId, this.secretFingerprint(apiKey))
    } else {
      this.#rememberedFingerprints.delete(connectionId)
    }
  }

  /**
   * P4R7-1: Observes a fresh OS keychain read for `connectionId`. If the secret changed or vanished
   * externally since Desktop last wrote or read it, immediately advances `credentialGeneration`
   * and notifies listeners so active admission pins and assistant pins are invalidated before use.
   */
  private observeRememberedKeychainRead(connectionId: string, apiKey: string | null): boolean {
    const nextFp = apiKey !== null ? this.secretFingerprint(apiKey) : null
    const prevFp = this.#rememberedFingerprints.get(connectionId)
    if (nextFp !== null) {
      this.#rememberedFingerprints.set(connectionId, nextFp)
    } else {
      this.#rememberedFingerprints.delete(connectionId)
    }
    if (prevFp !== undefined && prevFp !== nextFp) {
      this.bumpCredentialGeneration(connectionId)
      for (const listener of this.externalCredentialListeners) {
        try {
          listener(connectionId)
        } catch {
          /* listeners must never break keychain inspection */
        }
      }
      return true
    }
    return false
  }

  private bumpCredentialGeneration(connectionId: string): number {
    const next = (this.credGens.get(connectionId) ?? 0) + 1
    this.credGens.set(connectionId, next)
    return next
  }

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

  getConfigRevision(): number {
    if (!this.hasPreferenceTable()) return this.fallbackConfigRevision
    try {
      const row = this.q.db.prepare("SELECT value FROM preference WHERE key='configRevision'").get()
      if (!row) return 0
      const parsed = Number(row.value)
      return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
    } catch {
      return this.fallbackConfigRevision
    }
  }

  bumpConfigRevisionInTx(): number {
    const next = this.getConfigRevision() + 1
    if (this.hasPreferenceTable()) {
      this.q.db
        .prepare("INSERT INTO preference(key, value) VALUES('configRevision', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run(String(next))
    }
    this.fallbackConfigRevision = next
    return next
  }

  constructor(
    q: Queue,
    profile: string,
    entry: Factory = nativeEntry,
    checkKeychainPersistence?: KeychainPersistenceCheck,
  ) {
    if (typeof profile !== 'string' || !profile.trim()) throw Error('invalid_connection')
    this.q = q
    this.profile = createHash('sha256').update(profile).digest('hex')
    this.entry = entry
    this.checkKeychainPersistence = checkKeychainPersistence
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

  private accountV2(conn: Pick<ConnectionRecord, 'id' | 'provider' | 'baseUrl'>, generation?: string | null): string {
    return connectionKeyringAccountV2(this.profile, conn, generation)
  }

  private hasPreferenceTable(): boolean {
    try {
      return !!this.q.db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='preference'")
        .get()
    } catch {
      return false
    }
  }

  private readKeychainGens(): Record<string, string> {
    if (!this.hasPreferenceTable()) return {}
    try {
      const row = this.q.db.prepare("SELECT value FROM preference WHERE key='keychainGen'").get()
      if (!row) return {}
      const parsed = JSON.parse(String(row.value)) as Record<string, unknown>
      const byProfile = parsed && typeof parsed === 'object' ? parsed[this.profile] : null
      if (!byProfile || typeof byProfile !== 'object' || Array.isArray(byProfile)) return {}
      const out: Record<string, string> = {}
      for (const [k, v] of Object.entries(byProfile as Record<string, unknown>)) {
        if (typeof v === 'string' && /^[0-9a-f-]{8,64}$/i.test(v)) out[k] = v
      }
      return out
    } catch {
      return {}
    }
  }

  private writeKeychainGensInTx(gens: Record<string, string>): void {
    if (!this.hasPreferenceTable()) return
    let all: Record<string, Record<string, string>> = {}
    try {
      const row = this.q.db.prepare("SELECT value FROM preference WHERE key='keychainGen'").get()
      if (row) {
        const parsed = JSON.parse(String(row.value))
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          all = parsed as Record<string, Record<string, string>>
        }
      }
    } catch { /* overwrite malformed */ }
    if (Object.keys(gens).length > 0) all[this.profile] = gens
    else delete all[this.profile]
    this.q.db
      .prepare("INSERT INTO preference(key, value) VALUES('keychainGen', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(JSON.stringify(all))
  }

  private readPendingKeychainList(prefKey: 'keychainPendingDelete' | 'keychainPendingStage'): string[] {
    if (!this.hasPreferenceTable()) return []
    try {
      const row = this.q.db.prepare('SELECT value FROM preference WHERE key=?').get(prefKey)
      if (!row) return []
      const parsed = JSON.parse(String(row.value)) as Record<string, unknown>
      const list = parsed && typeof parsed === 'object' ? parsed[this.profile] : null
      return Array.isArray(list) ? list.filter((s): s is string => typeof s === 'string' && s.length > 0) : []
    } catch {
      return []
    }
  }

  private writePendingKeychainListInTx(
    prefKey: 'keychainPendingDelete' | 'keychainPendingStage',
    accounts: readonly string[],
  ): void {
    if (!this.hasPreferenceTable()) return
    let all: Record<string, string[]> = {}
    try {
      const row = this.q.db.prepare('SELECT value FROM preference WHERE key=?').get(prefKey)
      if (row) {
        const parsed = JSON.parse(String(row.value))
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          all = parsed as Record<string, string[]>
        }
      }
    } catch { /* overwrite malformed */ }
    const unique = [...new Set(accounts)]
    if (unique.length > 0) all[this.profile] = unique
    else delete all[this.profile]
    this.q.db
      .prepare('INSERT INTO preference(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(prefKey, JSON.stringify(all))
  }

  private readPendingKeychainDeletes(): string[] {
    return this.readPendingKeychainList('keychainPendingDelete')
  }

  private writePendingKeychainDeletesInTx(accounts: readonly string[]): void {
    this.writePendingKeychainListInTx('keychainPendingDelete', accounts)
  }

  private readPendingKeychainStages(): string[] {
    return this.readPendingKeychainList('keychainPendingStage')
  }

  private writePendingKeychainStagesInTx(accounts: readonly string[]): void {
    this.writePendingKeychainListInTx('keychainPendingStage', accounts)
  }

  /**
   * Best-effort recovery of any abandoned staged or obsolete keychain credentials left behind by
   * a prior crash or locked-keychain maintenance pass (P4R2-8 / P4R2-9). Never deletes any account
   * currently referenced by an active connection's generation binding.
   */
  async recoverPendingKeychainCleanup(): Promise<void> {
    if (!this.hasPreferenceTable()) return
    return this.serial(async () => {
      const gens = this.readKeychainGens()
      const activeAccounts = new Set<string>()
      for (const c of this.listConnections()) {
        if (c.credential !== 'remembered') continue
        activeAccounts.add(this.activeAccountForConnection(c, gens))
        const rawBase = this.storedRawBaseUrl(c.id)
        if (rawBase && rawBase !== c.baseUrl) {
          activeAccounts.add(this.activeAccountForConnection({ ...c, baseUrl: rawBase }, gens))
        }
      }
      const revokedConns = storage(() =>
        this.q.db
          .prepare("SELECT id,name,provider,baseUrl,credential,keyBinding,legacyModel,state FROM connection WHERE profile=? AND state='revoked' ORDER BY rowid")
          .all(this.profile),
      ).map(decodeConnectionRow)
      const revokedAccountsById = new Map<string, string[]>()
      const revokedAccounts: string[] = []
      for (const conn of revokedConns) {
        const accts = this.allCandidateKeychainAccounts(conn, gens).filter(a => !activeAccounts.has(a))
        revokedAccountsById.set(conn.id, accts)
        revokedAccounts.push(...accts)
      }
      const pendingDeletes = this.readPendingKeychainDeletes()
      const pendingStages = this.readPendingKeychainStages()
      const candidates = [...new Set([...pendingDeletes, ...pendingStages, ...revokedAccounts])].filter(
        a => !activeAccounts.has(a),
      )
      if (candidates.length === 0 && pendingStages.length === 0 && revokedConns.length === 0) return
      const stillPending: string[] = []
      const deletedSet = new Set<string>()
      for (const acct of candidates) {
        try {
          await this.keyringByAccount(acct, e => e.deleteCredential())
          deletedSet.add(acct)
        } catch {
          stillPending.push(acct)
        }
      }
      try {
        this.write(() => {
          this.writePendingKeychainStagesInTx([])
          this.writePendingKeychainDeletesInTx(stillPending)
          for (const [revokedId, accts] of revokedAccountsById) {
            if (accts.every(a => deletedSet.has(a))) {
              this.q.db
                .prepare("UPDATE connection SET state='forgotten' WHERE profile=? AND id=? AND state='revoked'")
                .run(this.profile, revokedId)
            }
          }
        })
      } catch { /* best-effort maintenance */ }
    })
  }

  private activeAccountForConnection(conn: ConnectionRecord, gens?: Record<string, string>): string {
    if (conn.keyBinding === 'v1-model' && conn.legacyModel) {
      return this.accountV1(conn, conn.legacyModel)
    }
    const gen = (gens ?? this.readKeychainGens())[conn.id]
    return this.accountV2(conn, gen)
  }

  private storedRawBaseUrl(id: string): string | null {
    try {
      const row = this.q.db
        .prepare('SELECT baseUrl FROM connection WHERE profile=? AND id=?')
        .get(this.profile, id) as { baseUrl?: unknown } | undefined
      return typeof row?.baseUrl === 'string' ? row.baseUrl : null
    } catch {
      return null
    }
  }

  /**
   * Returns ALL possible keychain account aliases for a connection (active binding, ungenerated v2,
   * generation-scoped v2, legacy v1-model, plus any raw un-normalized legacy baseUrl variants) so
   * connection removal, key replacement, endpoint changes, and lazy re-keying can never orphan a secret (P4R3-9, P4R3-10).
   */
  private allCandidateKeychainAccounts(
    conn: ConnectionRecord,
    gens?: Record<string, string>,
    rawBaseUrlOverride?: string | null,
  ): string[] {
    const genMap = gens ?? this.readKeychainGens()
    const gen = genMap[conn.id]
    const rawBaseUrl = rawBaseUrlOverride !== undefined ? rawBaseUrlOverride : this.storedRawBaseUrl(conn.id)
    const bases = [conn.baseUrl]
    if (rawBaseUrl && rawBaseUrl !== conn.baseUrl) bases.push(rawBaseUrl)
    const accounts: string[] = [this.activeAccountForConnection(conn, genMap)]
    for (const baseUrl of bases) {
      const ref = { id: conn.id, provider: conn.provider, baseUrl }
      accounts.push(this.accountV2(ref))
      if (gen) accounts.push(this.accountV2(ref, gen))
      if (conn.legacyModel) accounts.push(this.accountV1(ref, conn.legacyModel))
    }
    return [...new Set(accounts)]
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

  private active(
    expected: Target,
    options?: { allowHistoricalTarget?: boolean },
  ): { conn: ConnectionRecord; target: Target } {
    if (!pinnedTarget.safeParse(expected).success) throw Error('connection_changed')
    const conn = this.storedConnection(expected.id)
    const session = this.#session.get(conn.id)
    if (
      conn.state !== 'active' ||
      conn.provider !== expected.provider ||
      !sameCompatBaseUrl(conn.provider, conn.baseUrl, expected.baseUrl) ||
      conn.credential !== expected.credential ||
      !isValidModelId(conn.provider, expected.model) ||
      !Number.isSafeInteger(expected.contextTokens) ||
      !Number.isSafeInteger(expected.maxTokens) ||
      expected.maxTokens < 64 ||
      expected.maxTokens >= expected.contextTokens ||
      (session && (conn.credential !== 'session' || session.account !== this.accountV2(conn)))
    ) {
      throw Error('connection_changed')
    }
    if (options?.allowHistoricalTarget) {
      // Confirmed historical job target on an active connection: validate independently of keyBinding
      // version and legacyModel while retaining strict active/provider/baseUrl/credential/bounds checks (P4-13).
      return { conn, target: { ...expected } }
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
        if (expected.model !== conn.legacyModel && !routes.some(r => r.modelId === expected.model)) {
          throw Error('connection_changed')
        }
        const defLimits = resolveModelLimits(conn.provider, expected.model)
        const v6Context = conn.provider === 'openai-compatible' ? 32768 : 128000
        const matchesDefault =
          expected.contextTokens === defLimits.contextTokens && expected.maxTokens === defLimits.maxTokens
        // Allow migrated v6 token limits regardless of keyBinding ('none', 'v1-model', or lazily re-keyed 'v2') (P4-13).
        const matchesV6 = expected.contextTokens === v6Context && expected.maxTokens === 8192
        const matchesAnyRouteModel = routes.some(
          r => r.modelId === expected.model && expected.maxTokens >= 64 && expected.maxTokens < expected.contextTokens,
        )
        if (!matchesDefault && !matchesV6 && !matchesAnyRouteModel) {
          throw Error('connection_changed')
        }
      }
    }
    return { conn, target: { ...expected } }
  }

  async availability(): Promise<'available' | 'locked' | 'missing'> {
    if (this.checkKeychainPersistence) {
      const persistentStatus = await this.checkKeychainPersistence()
      if (persistentStatus !== 'available') return persistentStatus
    }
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
    // P4R4-5: Compare the newly submitted key against EVERY final canonicalized value BEFORE insertion.
    if (
      containsAuthUrl(name) ||
      (apiKey &&
        (name.includes(apiKey) ||
          t.baseUrl.includes(apiKey) ||
          (parsed.data.baseUrl ?? '').includes(apiKey) ||
          model.includes(apiKey)))
    ) {
      throw Error('invalid_connection')
    }
    const textsToScreen = [name, parsed.data.baseUrl ?? '', t.baseUrl, model].filter(Boolean)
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
      if (remember && this.checkKeychainPersistence) {
        const persistentStatus = await this.checkKeychainPersistence()
        if (persistentStatus !== 'available') throw Error('keyring_unavailable')
      }
      // P4R3-7 + P4R4-5: Screen freshly against ALL active session keys AND fresh OS keychain remembered keys
      // INSIDE the serialized critical section immediately before insertion. Always fail closed when remembered
      // credentials exist and cannot be freshly read (never fall back to stale cached secrets).
      if (await this.containsAnySecretInLocked(textsToScreen)) {
        throw Error('secret_in_message')
      }
      // Record the account before its password. A crash between stores leaves
      // a disabled reference that can still be removed, never an orphaned key.
      this.write(() => {
        this.q.db
          .prepare(
            'INSERT INTO connection(profile,id,name,provider,baseUrl,credential,keyBinding,legacyModel,state) VALUES(?,?,?,?,?,?,?,?,?)',
          )
          .run(this.profile, conn.id, conn.name, conn.provider, conn.baseUrl, conn.credential, conn.keyBinding, conn.legacyModel, conn.state)
        if (!remember) this.bumpConfigRevisionInTx()
      })
      if (apiKey && remember) {
        const acct = this.accountV2(conn)
        const useJournal = this.hasPreferenceTable()
        if (useJournal) {
          this.write(() => {
            this.writePendingKeychainStagesInTx([...this.readPendingKeychainStages(), acct])
          })
        }
        try {
          await this.keyringByAccount(acct, e => e.setPassword(apiKey))
          const updated = this.write(() => {
            const res = this.q.db
              .prepare("UPDATE connection SET state='active' WHERE profile=? AND id=? AND state='pending'")
              .run(this.profile, conn.id)
            if (res.changes) {
              if (useJournal) {
                this.writePendingKeychainStagesInTx(this.readPendingKeychainStages().filter(a => a !== acct))
              }
              this.bumpConfigRevisionInTx()
            }
            return res
          })
          if (!updated.changes) throw Error('connection_changed')
          this.#loadedSecrets.set(conn.id, apiKey)
          this.recordIntentionalRememberedSecret(conn.id, apiKey)
          this.bumpCredentialGeneration(conn.id)
        } catch (err) {
          let deleted = false
          try {
            await this.keyringByAccount(acct, e => e.deleteCredential())
            deleted = true
          } catch { /* retain durable cleanup record below */ }
          if (useJournal) {
            try {
              this.write(() => {
                if (deleted) {
                  this.writePendingKeychainStagesInTx(this.readPendingKeychainStages().filter(a => a !== acct))
                } else {
                  this.writePendingKeychainStagesInTx(this.readPendingKeychainStages().filter(a => a !== acct))
                  this.writePendingKeychainDeletesInTx([...this.readPendingKeychainDeletes(), acct])
                }
              })
            } catch { /* best-effort record */ }
          }
          throw err
        }
      } else if (apiKey) {
        this.#session.set(conn.id, { account: this.accountV2(conn), apiKey })
        this.bumpCredentialGeneration(conn.id)
      } else {
        this.bumpCredentialGeneration(conn.id)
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

  /** Non-reentrant helper for use INSIDE `this.serial(...)` (P4R3-7, P4R4-5). Always fails closed on locked keyring. */
  private async containsAnySecretInLocked(texts: readonly string[]): Promise<boolean> {
    const nonEmpty = texts.filter(Boolean)
    if (!nonEmpty.length) return false
    if (nonEmpty.some(t => this.containsActiveSecret(t))) return true
    const remembered = this.listConnections().filter(c => c.state === 'active' && c.credential === 'remembered')
    if (!remembered.length) return false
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
      const validKey = apiKey && key.safeParse(apiKey).success ? apiKey : null
      this.observeRememberedKeychainRead(current.id, validKey)
      if (!validKey) {
        this.#loadedSecrets.delete(current.id)
        continue
      }
      this.#loadedSecrets.set(current.id, validKey)
      if (nonEmpty.some(t => t.includes(validKey))) return true
    }
    return nonEmpty.some(t => this.containsActiveSecret(t))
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
    return this.serial(() => this.containsAnySecretInLocked(nonEmpty))
  }

  async containsAnySecret(text: string): Promise<boolean> {
    return this.containsAnySecretIn([text])
  }

  private async readKeychainSecret(conn: ConnectionRecord): Promise<string | null> {
    if (conn.keyBinding === 'v1-model' && conn.legacyModel) {
      const acctV1 = this.accountV1(conn, conn.legacyModel)
      const val = await this.keyringByAccount(acctV1, e => e.getPassword())
      if (val) return val
      const rawBase = this.storedRawBaseUrl(conn.id)
      if (rawBase && rawBase !== conn.baseUrl) {
        const rawVal = await this.keyringByAccount(
          this.accountV1({ ...conn, baseUrl: rawBase }, conn.legacyModel),
          e => e.getPassword(),
        )
        if (rawVal) return rawVal
      }
      return null
    }
    const gens = this.readKeychainGens()
    const acctV2 = this.activeAccountForConnection(conn, gens)
    const val = await this.keyringByAccount(acctV2, e => e.getPassword())
    if (val) return val
    const rawBase = this.storedRawBaseUrl(conn.id)
    if (rawBase && rawBase !== conn.baseUrl) {
      const rawVal = await this.keyringByAccount(
        this.accountV2({ ...conn, baseUrl: rawBase }, gens[conn.id]),
        e => e.getPassword(),
      )
      if (rawVal) return rawVal
    }
    return null
  }

  private async readAndMaybeRekeySecret(conn: ConnectionRecord): Promise<string> {
    if (conn.keyBinding === 'v1-model' && conn.legacyModel) {
      const acctV1 = this.accountV1(conn, conn.legacyModel)
      let apiKey = await this.keyringByAccount(acctV1, e => e.getPassword())
      let matchedV1Account = acctV1
      if (!apiKey) {
        const rawBase = this.storedRawBaseUrl(conn.id)
        if (rawBase && rawBase !== conn.baseUrl) {
          const rawV1 = this.accountV1({ ...conn, baseUrl: rawBase }, conn.legacyModel)
          apiKey = await this.keyringByAccount(rawV1, e => e.getPassword())
          if (apiKey) matchedV1Account = rawV1
        }
      }
      if (!apiKey || !key.safeParse(apiKey).success) throw Error('credential_missing')
      // P4R3-9: Journal lazy v1->v2 migration BEFORE writing v2, record old v1 in keychainPendingDelete
      // atomically with the keyBinding switch, and roll back / retain pending cleanup on any failure.
      const acctV2 = this.accountV2(conn)
      const useJournal = this.hasPreferenceTable()
      if (useJournal) {
        try {
          this.write(() => {
            this.writePendingKeychainStagesInTx([...this.readPendingKeychainStages(), acctV2])
          })
        } catch {
          // If journal cannot be recorded, skip lazy re-keying and return the valid v1 key.
          return apiKey
        }
      }
      let committed = false
      try {
        await this.keyringByAccount(acctV2, e => e.setPassword(apiKey))
        const changed = this.write(() => {
          const res = this.q.db
            .prepare("UPDATE connection SET baseUrl=?, keyBinding='v2' WHERE profile=? AND id=? AND state='active' AND keyBinding='v1-model'")
            .run(conn.baseUrl, this.profile, conn.id)
          if (useJournal) {
            this.writePendingKeychainStagesInTx(this.readPendingKeychainStages().filter(a => a !== acctV2))
            if (res.changes) {
              const obsoleteV1 = matchedV1Account === acctV1 ? [acctV1] : [acctV1, matchedV1Account]
              this.writePendingKeychainDeletesInTx([...this.readPendingKeychainDeletes(), ...obsoleteV1])
            }
          }
          return res.changes
        })
        if (changed) {
          committed = true
        } else {
          throw Error('connection_changed')
        }
      } catch {
        if (!committed) {
          let rolledBack = false
          try {
            await this.keyringByAccount(acctV2, e => e.deleteCredential())
            rolledBack = true
          } catch { /* retain durable cleanup record below */ }
          if (useJournal) {
            try {
              this.write(() => {
                this.writePendingKeychainStagesInTx(this.readPendingKeychainStages().filter(a => a !== acctV2))
                if (!rolledBack) {
                  this.writePendingKeychainDeletesInTx([...this.readPendingKeychainDeletes(), acctV2])
                }
              })
            } catch { /* best-effort record */ }
          }
        }
        return apiKey
      }
      // Best-effort post-commit deletion of v1; if it fails, acctV1 is already durably in keychainPendingDelete!
      try {
        const obsoleteV1 = matchedV1Account === acctV1 ? [acctV1] : [acctV1, matchedV1Account]
        const deletedV1 = new Set<string>()
        for (const oldAcct of obsoleteV1) {
          try {
            await this.keyringByAccount(oldAcct, e => e.deleteCredential())
            deletedV1.add(oldAcct)
          } catch { /* remains in keychainPendingDelete */ }
        }
        if (useJournal && deletedV1.size > 0) {
          this.write(() => {
            this.writePendingKeychainDeletesInTx(
              this.readPendingKeychainDeletes().filter(a => !deletedV1.has(a)),
            )
          })
        }
      } catch { /* remains in keychainPendingDelete */ }
      return apiKey
    }
    const gens = this.readKeychainGens()
    let apiKey = await this.keyringByAccount(this.activeAccountForConnection(conn, gens), e => e.getPassword())
    if (!apiKey) {
      const rawBase = this.storedRawBaseUrl(conn.id)
      if (rawBase && rawBase !== conn.baseUrl) {
        const rawAcct = this.accountV2({ ...conn, baseUrl: rawBase }, gens[conn.id])
        apiKey = await this.keyringByAccount(rawAcct, e => e.getPassword())
        if (apiKey && key.safeParse(apiKey).success) {
          // P4R4-6: Journaled lazy re-key from legacy raw-URL v2 binding to canonical URL binding,
          // atomically committing canonical baseUrl + new generation and scheduling raw-account deletion.
          const useJournal = this.hasPreferenceTable()
          const nextGen = useJournal ? randomUUID() : undefined
          const canonAcct = this.accountV2(conn, nextGen)
          if (useJournal) {
            try {
              this.write(() => {
                this.writePendingKeychainStagesInTx([...this.readPendingKeychainStages(), canonAcct])
              })
            } catch {
              return apiKey
            }
          }
          let committed = false
          try {
            await this.keyringByAccount(canonAcct, e => e.setPassword(apiKey!))
            const changed = this.write(() => {
              const res = this.q.db
                .prepare(
                  "UPDATE connection SET baseUrl=? WHERE profile=? AND id=? AND state='active' AND credential='remembered' AND keyBinding='v2' AND baseUrl=?",
                )
                .run(conn.baseUrl, this.profile, conn.id, rawBase)
              if (useJournal) {
                this.writePendingKeychainStagesInTx(this.readPendingKeychainStages().filter(a => a !== canonAcct))
                if (res.changes) {
                  const nextGens = { ...this.readKeychainGens(), [conn.id]: nextGen! }
                  this.writeKeychainGensInTx(nextGens)
                  this.writePendingKeychainDeletesInTx([...this.readPendingKeychainDeletes(), rawAcct])
                }
              }
              return res.changes
            })
            if (changed) {
              committed = true
            } else {
              throw Error('connection_changed')
            }
          } catch {
            if (!committed) {
              let rolledBack = false
              try {
                await this.keyringByAccount(canonAcct, e => e.deleteCredential())
                rolledBack = true
              } catch { /* retain durable cleanup record below */ }
              if (useJournal) {
                try {
                  this.write(() => {
                    this.writePendingKeychainStagesInTx(this.readPendingKeychainStages().filter(a => a !== canonAcct))
                    if (!rolledBack) {
                      this.writePendingKeychainDeletesInTx([...this.readPendingKeychainDeletes(), canonAcct])
                    }
                  })
                } catch { /* best-effort record */ }
              }
            }
            return apiKey
          }
          try {
            await this.keyringByAccount(rawAcct, e => e.deleteCredential())
            if (useJournal) {
              this.write(() => {
                this.writePendingKeychainDeletesInTx(
                  this.readPendingKeychainDeletes().filter(a => a !== rawAcct),
                )
              })
            }
          } catch { /* remains in keychainPendingDelete */ }
          return apiKey
        }
      }
    }
    if (!apiKey || !key.safeParse(apiKey).success) throw Error('credential_missing')
    return apiKey
  }

  private async deleteStoredKeychainCredentials(conn: ConnectionRecord, gens?: Record<string, string>): Promise<void> {
    for (const acct of this.allCandidateKeychainAccounts(conn, gens)) {
      await this.keyringByAccount(acct, e => e.deleteCredential())
    }
  }

  async reauthorize(expected: Target, apiKey: string): Promise<void> {
    if (!key.safeParse(apiKey).success) throw Error('invalid_connection')
    const pinned = { ...expected }
    return this.serial(async () => {
      const { conn, target } = this.active(pinned)
      if (conn.credential !== 'session' || this.#session.has(conn.id)) throw Error('connection_changed')
      destination({ ...target, baseUrl: conn.baseUrl, apiKey })
      this.#session.set(conn.id, { account: this.accountV2(conn), apiKey })
      this.bumpCredentialGeneration(conn.id)
    })
  }

  /**
   * Connection-scoped session restoration (P4R2-20, P4R4-4): works even for decoupled connections that have
   * not yet been assigned a representative model (`model === ''`), while verifying the caller's expected
   * provider and canonical endpoint INSIDE the serialized critical section so an in-flight Apply moving
   * the connection to a different host can never bind the restored key to the wrong endpoint.
   */
  async reauthorizeConnection(
    connectionId: string,
    apiKey: string,
    expected: { provider: ProviderKind; baseUrl: string | null },
  ): Promise<void> {
    if (!z.uuid().safeParse(connectionId).success) throw Error('connection_missing')
    if (!key.safeParse(apiKey).success || containsAuthUrl(apiKey)) throw Error('invalid_connection')
    const expectedCanon = canonicalizeProviderBaseUrl(expected.provider, expected.baseUrl)
    if (!expectedCanon.ok) throw Error('connection_changed')
    return this.serial(async () => {
      const conn = this.storedConnection(connectionId)
      if (conn.state !== 'active' || conn.credential !== 'session' || this.#session.has(conn.id)) {
        throw Error('connection_changed')
      }
      if (conn.provider !== expected.provider || conn.baseUrl !== expectedCanon.baseUrl) {
        throw Error('connection_changed')
      }
      if (conn.name.includes(apiKey) || conn.baseUrl.includes(apiKey)) throw Error('invalid_connection')
      if (conn.legacyModel && conn.legacyModel.includes(apiKey)) throw Error('invalid_connection')
      for (const r of this.routesForConnection(conn.id)) {
        if (r.modelId.includes(apiKey)) throw Error('invalid_connection')
      }
      connectionDestination({ provider: conn.provider, baseUrl: conn.baseUrl, apiKey }, true)
      this.#session.set(conn.id, { account: this.accountV2(conn), apiKey })
      this.bumpCredentialGeneration(conn.id)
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
        this.bumpConfigRevisionInTx()
      })
      this.#session.delete(conn.id)
      this.#loadedSecrets.delete(conn.id)
      this.recordIntentionalRememberedSecret(conn.id, null)
      this.bumpCredentialGeneration(conn.id)
      if (remembered) {
        const gens = this.readKeychainGens()
        await this.deleteStoredKeychainCredentials(conn, gens)
        this.write(() => {
          this.q.db
            .prepare("UPDATE connection SET state='forgotten' WHERE profile=? AND id=?")
            .run(this.profile, id)
          if (gens[id]) {
            const nextGens = { ...gens }
            delete nextGens[id]
            this.writeKeychainGensInTx(nextGens)
          }
        })
      }
    })
  }

  assign(
    ids: Partial<Record<Role, string | null>>,
    options?: {
      /** When false (default), updating `extract` preserves an active separate `reasoning` route (P4R4-12). */
      replaceSeparateReasoning?: boolean
      /** P4R5-8: Roles that must ONLY be written when still unassigned in live SQLite inside the writer tx. */
      onlyIfUnset?: readonly Role[]
      /** Optional pre-commit validation invoked with the final live routes inside the SQLite transaction (P4R4-11). */
      validatePlannedRoutes?: (routes: Readonly<Partial<Record<RouteRole, RouteRecord>>>) => void
    },
  ) {
    const parsed = z.partialRecord(role, z.uuid().nullable()).safeParse(ids)
    if (!parsed.success) throw Error('invalid_connection')
    const onlyIfUnsetSet = new Set(options?.onlyIfUnset ?? [])
    this.write(() => {
      const liveBefore = this.listRoutes()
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
      if ('chat' in parsed.data && (!onlyIfUnsetSet.has('chat') || liveBefore.interaction === null)) {
        setRole('interaction', parsed.data.chat ?? null)
      }
      // An unset Template route follows Assistant. Concurrent Setup must preserve that choice too.
      if ('schema' in parsed.data && (!onlyIfUnsetSet.has('schema') ||
        (liveBefore.schemaSuggestion === null && liveBefore.interaction === null))) {
        setRole('schemaSuggestion', parsed.data.schema ?? null)
      }
      if (
        'extract' in parsed.data &&
        (!onlyIfUnsetSet.has('extract') || (liveBefore.fields === null && liveBefore.reasoning === null))
      ) {
        const extractId = parsed.data.extract ?? null
        // P4R4-12: Check LIVE routes inside the writer transaction; preserve an active separate
        // reasoning route unless the caller explicitly authorizes replacing both extraction roles.
        const hasSeparateReasoning = Boolean(
          liveBefore.reasoning &&
            (!liveBefore.fields ||
              liveBefore.reasoning.connectionId !== liveBefore.fields.connectionId ||
              liveBefore.reasoning.modelId !== liveBefore.fields.modelId),
        )
        setRole('fields', extractId)
        if (!hasSeparateReasoning || options?.replaceSeparateReasoning === true) {
          setRole('reasoning', extractId)
        }
        const reasoning = this.effectiveRouteTarget('reasoning')
        if (reasoning) assertReasoningTarget(reasoning)
      }
      if (options?.validatePlannedRoutes) {
        const finalRoutes = this.listRoutes()
        const plannedByRole: Partial<Record<RouteRole, RouteRecord>> = {}
        for (const rName of ROUTE_ROLES) {
          if (finalRoutes[rName]) plannedByRole[rName] = finalRoutes[rName]!
        }
        options.validatePlannedRoutes(plannedByRole)
      }
      this.bumpConfigRevisionInTx()
    })
  }

  /** Serialized wrapper around `assign()` so Setup mutations queue strictly behind in-flight Apply operations (P4R4-12, P4R5-8). */
  async assignSerialized(
    ids: Partial<Record<Role, string | null>>,
    options?: {
      replaceSeparateReasoning?: boolean
      onlyIfUnset?: readonly Role[]
      validatePlannedRoutes?: (routes: Readonly<Partial<Record<RouteRole, RouteRecord>>>) => void
    },
  ): Promise<void> {
    return this.serial(async () => {
      this.assign(ids, options)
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
    if (roleName === 'interaction') return this.routeTarget('interaction')
    return this.routeTarget('schemaSuggestion') ?? this.routeTarget('interaction')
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
  snapshotConfig(pinned: Target, options?: { allowHistoricalTarget?: boolean }): ModelConfig | undefined {
    let conn: ConnectionRecord
    let target: Target
    try {
      const resolved = this.active(pinned, options)
      conn = resolved.conn
      target = resolved.target
    } catch {
      return undefined
    }
    const { provider, model, credential, contextTokens, maxTokens } = target
    const base: ModelConfig = {
      providerId: provider,
      id: model,
      baseUrl: conn.baseUrl,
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

  async load(pinned: Target, options?: { allowHistoricalTarget?: boolean }): Promise<ModelConfig> {
    const expected = { ...pinned }
    return this.serial(async () => {
      const { conn, target } = this.active(expected, options)
      const { provider, model, credential, contextTokens, maxTokens } = target
      const config: ModelConfig = {
        providerId: provider,
        id: model,
        baseUrl: conn.baseUrl,
        contextTokens,
        maxTokens,
        ...(provider === 'codex-cli' ? { codexAuthEpoch: this.codexAuthEpoch } : {}),
        ...(provider === 'claude-code' ? { claudeAuthEpoch: this.claudeAuthEpoch } : {}),
      }
      if (credential === 'none') return config
      if (credential === 'remembered') {
        const apiKey = await this.readAndMaybeRekeySecret(conn)
        this.active(target, options)
        const validKey = apiKey && key.safeParse(apiKey).success ? apiKey : null
        this.observeRememberedKeychainRead(conn.id, validKey)
        if (!validKey) {
          this.#loadedSecrets.delete(conn.id)
          throw Error('credential_missing')
        }
        this.#loadedSecrets.set(conn.id, validKey)
        return { ...config, apiKey: validKey }
      }
      const apiKey = this.#session.get(conn.id)?.apiKey
      if (!apiKey || !key.safeParse(apiKey).success) throw Error('credential_missing')
      this.active(target, options)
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
      if (conn.credential === 'remembered') {
        const apiKey = await this.readAndMaybeRekeySecret(conn)
        const freshConn = this.storedConnection(connectionId)
        if (freshConn.state !== 'active' || freshConn.credential !== 'remembered') throw Error('connection_changed')
        const validKey = apiKey && key.safeParse(apiKey).success ? apiKey : null
        this.observeRememberedKeychainRead(conn.id, validKey)
        if (!validKey) {
          this.#loadedSecrets.delete(conn.id)
          throw Error('credential_missing')
        }
        this.#loadedSecrets.set(conn.id, validKey)
        return { connection: freshConn, apiKey: validKey }
      }
      const apiKey = this.#session.get(conn.id)?.apiKey
      if (!apiKey || !key.safeParse(apiKey).success) throw Error('credential_missing')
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
      // P4R4-3 + P4R5-6: Mandatory optimistic concurrency check INSIDE the serialized critical section
      // before staging credentials or interpreting absent connections as intentional removals.
      if (
        typeof input.expectedConfigRevision !== 'number' ||
        !Number.isSafeInteger(input.expectedConfigRevision) ||
        input.expectedConfigRevision < 0 ||
        this.getConfigRevision() !== input.expectedConfigRevision
      ) {
        throw Error('config_conflict')
      }
      if (input.keys.some(k => k.remember === true) && this.checkKeychainPersistence) {
        const persistentStatus = await this.checkKeychainPersistence()
        if (persistentStatus !== 'available') throw Error('keyring_unavailable')
      }
      const allStoredRows = storage(() =>
        this.q.db
          .prepare('SELECT id, state FROM connection WHERE profile=?')
          .all(this.profile),
      ) as Array<{ id: string; state: string }>
      const retiredIds = new Set(
        allStoredRows.filter(r => r.state !== 'active').map(r => String(r.id)),
      )
      const existingAll = this.listConnections()
      const existingById = new Map(existingAll.map(c => [c.id, c]))
      const existingRoutes = this.listRoutes()
      const existingRouteLimits = new Map<string, { contextTokens: number; maxTokens: number }>()
      for (const r of Object.values(existingRoutes)) {
        if (r) existingRouteLimits.set(`${r.connectionId}\0${r.modelId}`, { contextTokens: r.contextTokens, maxTokens: r.maxTokens })
      }
      const typedKeysById = new Map<string, { apiKey: string; remember: boolean }>()
      for (const entry of input.keys) {
        if (!z.uuid().safeParse(entry.connectionId).success) throw Error('invalid_connection')
        // P4R2-7: Reject duplicate connectionId key entries so an earlier key can never be dropped from screening.
        if (typedKeysById.has(entry.connectionId)) throw Error('invalid_request')
        if (!key.safeParse(entry.key).success) throw Error('invalid_connection')
        if (containsAuthUrl(entry.key)) throw Error('invalid_connection')
        typedKeysById.set(entry.connectionId, { apiKey: entry.key, remember: Boolean(entry.remember) })
      }
      const allTypedKeys = [...typedKeysById.values()].map(v => v.apiKey)
      const containsBatchOrActiveSecret = (text: string | null | undefined): boolean => {
        if (!text) return false
        if (this.containsActiveSecret(text)) return true
        return allTypedKeys.some(k => text.includes(k))
      }
      const removedKeySet = new Set(input.removedKeys)
      const submittedIds = new Set<string>()

      // Pre-validate every submitted connection and cross-screen every name, raw URL, canonical URL, and modelId
      // against ALL newly supplied keys and active secrets before touching keychain or SQLite (P4-5 / P4R2-7).
      type PlannedConn = {
        id: string
        name: string
        provider: ProviderKind
        baseUrl: string
        /** P4R4-6: Raw SQLite baseUrl preserved when keeping an existing remembered credential bound to a legacy escaped URL. */
        persistedBaseUrl: string
        credential: 'none' | 'session' | 'remembered'
        keyBinding: KeyBinding
        legacyModel: string | null
        existing?: ConnectionRecord
        baseUrlChanged: boolean
        newKey?: { apiKey: string; remember: boolean }
        dropExistingKey: boolean
        stagedGeneration?: string
        stagedAccount?: string
      }
      const planned: PlannedConn[] = []
      for (const item of input.connections) {
        if (!z.uuid().safeParse(item.id).success) throw Error('invalid_connection')
        if (submittedIds.has(item.id)) throw Error('invalid_connection')
        // P4R2-2: Never allow Apply to reactivate a revoked, forgotten, or pending UUID.
        if (retiredIds.has(item.id)) throw Error('invalid_connection')
        submittedIds.add(item.id)
        const name = normalizeConnectionName(item.name)
        if (containsAuthUrl(name) || containsBatchOrActiveSecret(name)) throw Error('secret_in_message')
        if (containsBatchOrActiveSecret(item.baseUrl)) throw Error('secret_in_message')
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
        // P4R3-10: Verify canonical URL round-trip idempotence BEFORE staging credentials or committing SQLite!
        if (
          connectionDestination({ provider: item.provider, baseUrl: canonicalBase, apiKey: typed?.apiKey }, item.hasKey) !==
          canonicalBase
        ) {
          throw Error('invalid_connection')
        }
        if (containsBatchOrActiveSecret(canonicalBase)) throw Error('secret_in_message')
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
          dropExistingKey = Boolean(existing && existing.credential === 'remembered')
        } else {
          // Keeps existing remembered credential ONLY when active, not explicitly removed,
          // and canonical baseUrl did not change. Otherwise stores as 'session' (key needed unless already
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

        const preservedRawBase =
          credential === 'remembered' && !newKey && existing && !baseUrlChanged
            ? this.storedRawBaseUrl(existing.id)
            : null
        const persistedBaseUrl =
          preservedRawBase && preservedRawBase !== canonicalBase ? preservedRawBase : canonicalBase

        planned.push({
          id: item.id,
          name,
          provider: item.provider,
          baseUrl: canonicalBase,
          persistedBaseUrl,
          credential,
          keyBinding,
          legacyModel: baseUrlChanged ? null : (existing?.legacyModel ?? null),
          existing,
          baseUrlChanged,
          newKey,
          dropExistingKey,
        })
      }

      // Validate routes before touching keychain or SQLite, screening every modelId against ALL keys (P4-5),
      // and preserving existing migrated token limits when (connection, model, canonical endpoint, provider) are unchanged (P4-14).
      const plannedById = new Map(planned.map(p => [p.id, p]))
      const plannedRoutes: RouteRecord[] = []
      const plannedRouteByRole: Partial<Record<RouteRole, RouteRecord>> = {}
      for (const roleName of ROUTE_ROLES) {
        const routeSpec = input.routes[roleName]
        if (!routeSpec) continue
        const conn = plannedById.get(routeSpec.connectionId)
        if (!conn) throw Error('connection_missing')
        if (containsBatchOrActiveSecret(routeSpec.modelId)) throw Error('secret_in_message')
        if (!isValidModelId(conn.provider, routeSpec.modelId)) throw Error('invalid_connection')
        const prevRoleRoute = existingRoutes[roleName]
        const preservedLimits =
          conn.existing && !conn.baseUrlChanged
            ? (prevRoleRoute && prevRoleRoute.connectionId === conn.id && prevRoleRoute.modelId === routeSpec.modelId
                ? { contextTokens: prevRoleRoute.contextTokens, maxTokens: prevRoleRoute.maxTokens }
                : existingRouteLimits.get(`${conn.id}\0${routeSpec.modelId}`))
            : undefined
        const limits = preservedLimits ?? resolveModelLimits(conn.provider, routeSpec.modelId)
        const rec: RouteRecord = {
          role: roleName,
          connectionId: conn.id,
          modelId: routeSpec.modelId,
          contextTokens: limits.contextTokens,
          maxTokens: limits.maxTokens,
        }
        plannedRoutes.push(rec)
        plannedRouteByRole[roleName] = rec
      }

      const reasoning = plannedRouteByRole.reasoning ?? plannedRouteByRole.fields
      if (reasoning) {
        const provider = plannedById.get(reasoning.connectionId)!.provider
        assertReasoningTarget({ provider, model: reasoning.modelId })
      }

      // P4R3-7: Freshly screen all submitted names, raw/canonical URLs, and route modelIds against
      // ALL active session + freshly read OS keychain secrets INSIDE `this.serial(...)` before staging.
      const applyTextsToScreen: string[] = []
      for (const p of planned) {
        applyTextsToScreen.push(p.name, p.baseUrl)
      }
      for (const item of input.connections) {
        if (item.baseUrl) applyTextsToScreen.push(item.baseUrl)
      }
      for (const r of plannedRoutes) {
        applyTextsToScreen.push(r.modelId)
      }
      if (await this.containsAnySecretInLocked(applyTextsToScreen)) {
        throw Error('secret_in_message')
      }

      // P4R3-14: Validate caller settings (e.g. Catalog budgets) against the FINAL planned route limits
      // BEFORE staging any keychain credentials or committing SQLite!
      input.validatePlannedRoutes?.(plannedRouteByRole)

      // Identify removed connections (present in DB, absent in submitted list).
      const removedConns = existingAll.filter(c => !submittedIds.has(c.id))
      const changedConnectionIds: string[] = []
      const removedConnectionIds = removedConns.map(c => c.id)
      const changedConnectionSet = new Set<string>()
      for (const p of planned) {
        if (
          p.existing &&
          (p.baseUrlChanged ||
            p.existing.credential !== p.credential ||
            p.newKey !== undefined ||
            p.dropExistingKey)
        ) {
          changedConnectionIds.push(p.id)
          changedConnectionSet.add(p.id)
        }
      }
      const changedRouteRoles: RouteRole[] = []
      for (const roleName of ROUTE_ROLES) {
        const before = existingRoutes[roleName]
        const after = plannedRouteByRole[roleName] ?? null
        const same =
          before === null && after === null
            ? true
            : Boolean(
                before &&
                  after &&
                  before.connectionId === after.connectionId &&
                  before.modelId === after.modelId &&
                  !changedConnectionSet.has(after.connectionId),
              )
        if (!same) changedRouteRoles.push(roleName)
      }

      // Phase 1 & 2 (P4-6, P4R2-8, P4R2-9):
      // 1) Pre-allocate fresh generation-scoped keychain accounts and persist them to
      //    `preference['keychainPendingStage']` BEFORE writing to the OS keychain so even a crash
      //    between keychain staging and SQLite activation can never orphan credentials.
      // 2) Stage new/replacement remembered credentials and commit ALL SQLite rows (connections, routes,
      //    keychainGen, keychainPendingDelete, keychainPendingStage, plus workspace preferences via
      //    `onCommitInTx`) in ONE SINGLE atomic SQLite transaction.
      // 3) If EITHER keychain staging OR the SQLite activation transaction fails, roll back every
      //    staged keychain credential written in this pass, leaving prior credentials and SQLite untouched.
      const currentGens = this.readKeychainGens()
      const useGenerationBindings = this.hasPreferenceTable()
      const preallocatedStagedAccounts: string[] = []
      for (const p of planned) {
        if (p.newKey?.remember) {
          const gen = useGenerationBindings ? randomUUID() : undefined
          const acct = this.accountV2({ id: p.id, provider: p.provider, baseUrl: p.baseUrl }, gen)
          p.stagedGeneration = gen
          p.stagedAccount = acct
          preallocatedStagedAccounts.push(acct)
        }
      }
      if (preallocatedStagedAccounts.length > 0 && useGenerationBindings) {
        this.write(() => {
          this.writePendingKeychainStagesInTx([
            ...this.readPendingKeychainStages(),
            ...preallocatedStagedAccounts,
          ])
        })
      }

      // Collect ALL obsolete remembered account aliases (including legacy v1, ungenerated v2, and
      // any pre-canonicalization raw baseUrl aliases) to clean up AFTER the single atomic SQLite commit (P4R3-9, P4R3-10).
      const obsoleteAccounts: string[] = []
      const removedAccountsById = new Map<string, string[]>()
      for (const p of planned) {
        if (
          p.existing &&
          p.existing.credential === 'remembered' &&
          (p.newKey !== undefined || p.dropExistingKey || p.credential !== 'remembered')
        ) {
          for (const acct of this.allCandidateKeychainAccounts(p.existing, currentGens)) {
            if (acct !== p.stagedAccount) obsoleteAccounts.push(acct)
          }
        }
      }
      for (const removed of removedConns) {
        if (removed.credential === 'remembered') {
          const unique = this.allCandidateKeychainAccounts(removed, currentGens)
          removedAccountsById.set(removed.id, unique)
          obsoleteAccounts.push(...unique)
        }
      }

      // Compute next generation map cleanly.
      const nextGens: Record<string, string> = { ...currentGens }
      for (const p of planned) {
        if (p.stagedGeneration) nextGens[p.id] = p.stagedGeneration
        else if (p.credential !== 'remembered') delete nextGens[p.id]
      }
      for (const removed of removedConns) {
        delete nextGens[removed.id]
      }

      const attemptedStagedAccounts: string[] = []
      const preallocatedSet = new Set(preallocatedStagedAccounts)
      let nextConfigRevision = this.getConfigRevision()
      try {
        for (const p of planned) {
          if (p.newKey?.remember && p.stagedAccount) {
            // P4R3-8: Record BEFORE calling setPassword() so an ambiguous write (stores then rejects)
            // is ALWAYS rolled back and never loses its durable recovery record.
            attemptedStagedAccounts.push(p.stagedAccount)
            await this.keyringByAccount(p.stagedAccount, e => e.setPassword(p.newKey!.apiKey))
          }
        }

        // Phase 3: Commit connections + routes + generation bindings + pending cleanup + preferences in ONE atomic tx!
        this.write(() => {
          if (this.getConfigRevision() !== input.expectedConfigRevision) {
            throw Error('config_conflict')
          }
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
              p.persistedBaseUrl,
              p.credential,
              p.keyBinding,
              p.legacyModel,
            )
          }

          const insertRoute = this.q.db.prepare(
            'INSERT INTO route(profile,role,connectionId,modelId,contextTokens,maxTokens) VALUES(?,?,?,?,?,?)',
          )
          for (const r of plannedRoutes) {
            insertRoute.run(this.profile, r.role, r.connectionId, r.modelId, r.contextTokens, r.maxTokens)
          }

          if (useGenerationBindings) {
            this.writeKeychainGensInTx(nextGens)
            const remainingStages = this.readPendingKeychainStages().filter(a => !preallocatedSet.has(a))
            this.writePendingKeychainStagesInTx(remainingStages)
            const existingPending = this.readPendingKeychainDeletes()
            this.writePendingKeychainDeletesInTx([...existingPending, ...obsoleteAccounts])
          }

          // Commit caller preferences (e.g. extractionSettings + ocrModel) inside the SAME atomic transaction (P4R2-9).
          input.onCommitInTx?.()
          nextConfigRevision = this.bumpConfigRevisionInTx()
        })
      } catch (err) {
        // P4R2-8 + P4R3-8: Roll back EVERY attempted staged keychain entry (including one whose setPassword
        // rejected ambiguously!) and retain durable cleanup records for any entry not confirmed deleted.
        const failedDeletes: string[] = []
        const confirmedCleared = new Set<string>()
        const attemptedSet = new Set(attemptedStagedAccounts)
        for (const acct of preallocatedStagedAccounts) {
          if (!attemptedSet.has(acct)) confirmedCleared.add(acct)
        }
        for (const acct of attemptedStagedAccounts) {
          try {
            await this.keyringByAccount(acct, e => e.deleteCredential())
            confirmedCleared.add(acct)
          } catch {
            failedDeletes.push(acct)
          }
        }
        if (useGenerationBindings && preallocatedStagedAccounts.length > 0) {
          try {
            this.write(() => {
              const remainingStages = this.readPendingKeychainStages().filter(a => !confirmedCleared.has(a))
              this.writePendingKeychainStagesInTx(remainingStages)
              if (failedDeletes.length > 0) {
                this.writePendingKeychainDeletesInTx([...this.readPendingKeychainDeletes(), ...failedDeletes])
              }
            })
          } catch { /* best-effort record for future cleanup */ }
        }
        throw err
      }

      // Phase 4: Update in-memory session/loaded secrets immediately after SQLite activation committed.
      for (const p of planned) {
        if (p.newKey) {
          if (p.newKey.remember) {
            this.#session.delete(p.id)
            this.#loadedSecrets.set(p.id, p.newKey.apiKey)
            this.recordIntentionalRememberedSecret(p.id, p.newKey.apiKey)
          } else {
            this.#loadedSecrets.delete(p.id)
            this.recordIntentionalRememberedSecret(p.id, null)
            this.#session.set(p.id, {
              account: this.accountV2({ id: p.id, provider: p.provider, baseUrl: p.baseUrl }),
              apiKey: p.newKey.apiKey,
            })
          }
        } else if (p.credential === 'none' || p.dropExistingKey) {
          this.#session.delete(p.id)
          this.#loadedSecrets.delete(p.id)
          this.recordIntentionalRememberedSecret(p.id, null)
        }
        if (!p.existing || p.baseUrlChanged || Boolean(p.newKey) || p.dropExistingKey || p.credential !== p.existing.credential) {
          this.bumpCredentialGeneration(p.id)
        }
      }

      for (const removed of removedConns) {
        this.#session.delete(removed.id)
        this.#loadedSecrets.delete(removed.id)
        this.recordIntentionalRememberedSecret(removed.id, null)
        this.bumpCredentialGeneration(removed.id)
      }

      // Post-commit cleanup of obsolete, pending-delete, and abandoned staged keychain entries is strictly
      // recoverable best-effort maintenance (P4R2-9): NEVER fail Apply after SQLite activation committed!
      try {
        const activeAccountSet = new Set<string>()
        for (const p of planned) {
          if (p.credential !== 'remembered') continue
          const baseRec: ConnectionRecord = {
            id: p.id,
            name: p.name,
            provider: p.provider,
            baseUrl: p.baseUrl,
            credential: p.credential,
            keyBinding: p.keyBinding,
            legacyModel: p.legacyModel,
            state: 'active',
          }
          activeAccountSet.add(this.activeAccountForConnection(baseRec, nextGens))
          if (p.persistedBaseUrl !== p.baseUrl) {
            activeAccountSet.add(this.activeAccountForConnection({ ...baseRec, baseUrl: p.persistedBaseUrl }, nextGens))
          }
        }
        const priorRevoked = storage(() =>
          this.q.db
            .prepare("SELECT id,name,provider,baseUrl,credential,keyBinding,legacyModel,state FROM connection WHERE profile=? AND state='revoked' ORDER BY rowid")
            .all(this.profile),
        ).map(decodeConnectionRow)
        for (const rev of priorRevoked) {
          if (!removedAccountsById.has(rev.id)) {
            removedAccountsById.set(
              rev.id,
              this.allCandidateKeychainAccounts(rev, nextGens).filter(a => !activeAccountSet.has(a)),
            )
          }
        }
        const revokedExtra = [...removedAccountsById.values()].flat()
        const abandonedStages = this.readPendingKeychainStages().filter(a => !activeAccountSet.has(a))
        const toDelete = [...new Set([...this.readPendingKeychainDeletes(), ...obsoleteAccounts, ...abandonedStages, ...revokedExtra])].filter(
          a => !activeAccountSet.has(a),
        )
        const stillPending: string[] = []
        const deletedSet = new Set<string>()
        for (const acct of toDelete) {
          try {
            await this.keyringByAccount(acct, e => e.deleteCredential())
            deletedSet.add(acct)
          } catch {
            stillPending.push(acct)
          }
        }
        if (useGenerationBindings || removedAccountsById.size > 0) {
          this.write(() => {
            if (useGenerationBindings) {
              this.writePendingKeychainStagesInTx([])
              this.writePendingKeychainDeletesInTx(stillPending)
            }
            for (const [removedId, accts] of removedAccountsById) {
              if (accts.every(a => deletedSet.has(a))) {
                this.q.db
                  .prepare("UPDATE connection SET state='forgotten' WHERE profile=? AND id=?")
                  .run(this.profile, removedId)
              }
            }
          })
        }
      } catch {
        // Recoverable on next apply/startup via keychainPendingDelete/keychainPendingStage and state='revoked'.
      }

      return {
        connections: this.listConnections(),
        routes: this.listRoutes(),
        changedConnectionIds,
        removedConnectionIds,
        changedRouteRoles,
        configRevision: nextConfigRevision,
      }
    })
  }
}
