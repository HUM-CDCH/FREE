import type { z } from 'zod'
import { uuidSchema, type ModelConnection } from '../../shared/modelConnection.contract'
import { modelKeyEntrySchema, sameModelKeyAddress } from '../../shared/modelKeys.contract'
import { assertDefaultProviderConfigApiAllowed } from '../providerConfigGuard'

/**
 * This browser's keys for one Researcher Account, each bound to a connection's ID, provider and API base. A key is
 * never offered for another base. Accounts sharing one browser profile share its storage; the namespace keeps them
 * apart for the app, not against a script (the CSP is that defence). Entries have the shape `PUT /api/model-keys`
 * accepts, so the handoff sends them as stored.
 */
const PREFIX = 'free.modelKeys.v1:'
const META_PREFIX = 'free.modelKeys.meta.v1:'
type StoredModelKeys = Record<string, z.infer<typeof modelKeyEntrySchema>>
type Addressed = Pick<ModelConnection, 'id' | 'provider' | 'baseUrl'>

type StoredKeyMetaEntry = {
  rev: number
  token: string
  op: 'save' | 'remove'
  updatedAt: number
}
type StoredKeyMetaMap = Record<string, StoredKeyMetaEntry>

type PendingLocalRemoval = {
  /** Exact JSON of the raw entry observed when removal failed (or last seen before storage failed), or null if never observed. */
  observedRaw: string | null
  /** Exact cross-tab meta token observed when removal failed (or last seen before storage failed), or null if never observed. */
  observedToken: string | null
  /** Wall-clock ms when removal failed (fallback guard when storage was unreadable before any observation). */
  failedAt: number
}

type PendingAccountClear = {
  failedAt: number
  observedById: Map<string, { raw: string; token: string | null }>
}

type AccountPendingState = {
  /** Per-connection failed local removals/replacements tracked outside mounted UI state (P4R6-4). */
  removals: Map<string, PendingLocalRemoval>
  /** Set when `clearModelKeys(accountId)` could not verify deletion in storage. */
  clearAll: PendingAccountClear | null
  /** Connection IDs that received a verified save in this tab after `clearAll` was recorded. */
  verifiedSinceClear: Set<string>
}

export type ModelKeyRemovalToken = {
  /** Same-tab monotonic verified-save counter when the removal handoff was queued. */
  localSaveGen: number
  /** Shared cross-tab metadata token observed for this connection when queued, if available. */
  sharedToken: string | null
  /** Shared cross-tab metadata operation observed when queued, if available. */
  sharedOp: 'save' | 'remove' | null
  /** Raw serialized credential observed in storage when queued (`null` if absent or unreadable). */
  observedRaw: string | null
  /** True when `connectionId` was verified absent from storage at the moment the removal was queued. */
  verifiedAbsent: boolean
  /** Wall-clock ms when the removal handoff was queued. */
  queuedAt: number
}

function storage(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

function nextToken(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

// Module-level pending local removals & suppression state (survives closing/reopening Configure models — P4R6-4).
const pendingState = new Map<string, AccountPendingState>()
// Last observed raw entry + cross-tab token per (accountId, connectionId) while storage was readable.
const lastSeenSnapshots = new Map<string, Map<string, { raw: string; token: string | null }>>()
// Monotonic same-tab edit generations (split so verified saves always supersede older removals).
const localSaveGenerations = new Map<string, Map<string, number>>()
const localEditGenerations = new Map<string, Map<string, number>>()
let nextLocalGeneration = 0

function bumpLocalEditGeneration(accountId: string, connectionId: string, verifiedSave: boolean): number {
  nextLocalGeneration += 1
  let editMap = localEditGenerations.get(accountId)
  if (!editMap) {
    editMap = new Map()
    localEditGenerations.set(accountId, editMap)
  }
  editMap.set(connectionId, nextLocalGeneration)
  if (verifiedSave) {
    let saveMap = localSaveGenerations.get(accountId)
    if (!saveMap) {
      saveMap = new Map()
      localSaveGenerations.set(accountId, saveMap)
    }
    saveMap.set(connectionId, nextLocalGeneration)
  }
  return nextLocalGeneration
}

/** Monotonic edit generation for `(accountId, connectionId)`, bumped on every verified save or removal. */
export function modelKeyEditGeneration(accountId: string, connectionId: string): number {
  return localEditGenerations.get(accountId)?.get(connectionId) ?? 0
}

function recordLastSeen(accountId: string, connectionId: string, raw: string, token: string | null): void {
  let map = lastSeenSnapshots.get(accountId)
  if (!map) {
    map = new Map()
    lastSeenSnapshots.set(accountId, map)
  }
  map.set(connectionId, { raw, token })
}

function clearLastSeen(accountId: string, connectionId?: string): void {
  if (connectionId === undefined) {
    lastSeenSnapshots.delete(accountId)
    return
  }
  const map = lastSeenSnapshots.get(accountId)
  if (!map) return
  map.delete(connectionId)
  if (map.size === 0) lastSeenSnapshots.delete(accountId)
}

function getOrCreatePendingState(accountId: string): AccountPendingState {
  let state = pendingState.get(accountId)
  if (!state) {
    state = { removals: new Map(), clearAll: null, verifiedSinceClear: new Set() }
    pendingState.set(accountId, state)
  }
  return state
}

function prunePendingState(accountId: string): void {
  const state = pendingState.get(accountId)
  if (state && state.clearAll === null && state.removals.size === 0) {
    pendingState.delete(accountId)
  }
}

function recordPendingLocalRemoval(
  accountId: string,
  connectionId: string,
  observedRaw: string | null,
  observedToken: string | null,
): void {
  const state = getOrCreatePendingState(accountId)
  const existing = state.removals.get(connectionId)
  const fallback = lastSeenSnapshots.get(accountId)?.get(connectionId)
  state.removals.set(connectionId, {
    observedRaw: observedRaw ?? existing?.observedRaw ?? fallback?.raw ?? null,
    observedToken: observedToken ?? existing?.observedToken ?? fallback?.token ?? null,
    failedAt: existing?.failedAt ?? Date.now(),
  })
  state.verifiedSinceClear.delete(connectionId)
}

function clearPendingRemovalForId(accountId: string, connectionId: string, verifiedSave: boolean): void {
  const state = pendingState.get(accountId)
  if (!state) return
  state.removals.delete(connectionId)
  if (verifiedSave && state.clearAll) {
    state.verifiedSinceClear.add(connectionId)
  }
  prunePendingState(accountId)
}

function isStoredKeyMetaEntry(value: unknown): value is StoredKeyMetaEntry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return (
    typeof rec.rev === 'number' &&
    Number.isFinite(rec.rev) &&
    typeof rec.token === 'string' &&
    rec.token.length > 0 &&
    (rec.op === 'save' || rec.op === 'remove') &&
    typeof rec.updatedAt === 'number' &&
    Number.isFinite(rec.updatedAt)
  )
}

function readMetaResult(accountId: string): { ok: true; meta: StoredKeyMetaMap } | { ok: false } {
  const store = storage()
  if (!store) return { ok: false }
  let raw: string | null
  try {
    raw = store.getItem(META_PREFIX + accountId)
  } catch {
    return { ok: false }
  }
  if (raw === null) return { ok: true, meta: {} }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: true, meta: {} }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { ok: true, meta: {} }
  const meta: StoredKeyMetaMap = {}
  for (const [id, entry] of Object.entries(parsed)) {
    if (uuidSchema.safeParse(id).success && isStoredKeyMetaEntry(entry)) {
      meta[id] = entry
    }
  }
  return { ok: true, meta }
}

function recordMetaMutation(accountId: string, connectionId: string, op: 'save' | 'remove'): string | null {
  const store = storage()
  if (!store) return null
  const current = readMetaResult(accountId)
  const meta: StoredKeyMetaMap = current.ok ? { ...current.meta } : {}
  const prev = meta[connectionId]
  const token = nextToken()
  meta[connectionId] = {
    rev: (prev?.rev ?? 0) + 1,
    token,
    op,
    updatedAt: Date.now(),
  }
  try {
    store.setItem(META_PREFIX + accountId, JSON.stringify(meta))
    return token
  } catch {
    return null
  }
}

function removeMetaStorage(accountId: string): void {
  const store = storage()
  if (!store) return
  try {
    store.removeItem(META_PREFIX + accountId)
  } catch {
    // Best-effort metadata cleanup after primary key store was already cleared.
  }
}

function isPendingRemovalSuperseded(
  rawEntry: StoredModelKeys[string],
  metaEntry: StoredKeyMetaEntry | undefined,
  pending: PendingLocalRemoval,
): boolean {
  const serialized = JSON.stringify(rawEntry)
  if (metaEntry?.op === 'save') {
    if (pending.observedToken !== null) {
      if (metaEntry.token !== pending.observedToken) return true
    } else if (pending.observedRaw !== null) {
      if (serialized !== pending.observedRaw) return true
    } else if (metaEntry.updatedAt > pending.failedAt) {
      return true
    }
  }
  if (pending.observedRaw !== null && serialized !== pending.observedRaw) {
    return true
  }
  return false
}

function isClearSupersededForId(
  id: string,
  rawEntry: StoredModelKeys[string],
  metaEntry: StoredKeyMetaEntry | undefined,
  clearAll: PendingAccountClear,
): boolean {
  const observed = clearAll.observedById.get(id)
  const serialized = JSON.stringify(rawEntry)
  if (observed) {
    if (metaEntry?.op === 'save' && observed.token !== null && metaEntry.token !== observed.token) {
      return true
    }
    if (serialized !== observed.raw) return true
    return false
  }
  return Boolean(metaEntry?.op === 'save' && metaEntry.updatedAt > clearAll.failedAt)
}

/**
 * Each entry is read on its own, so one unreadable entry hides only itself and the next write keeps the others. Only
 * entries `PUT /api/model-keys` accepts are read: a connection ID that is not a UUID would make Studio refuse them all.
 * Distinguishes an inaccessible storage read (`ok: false`) from an empty storage slot (`ok: true, keys: {}`).
 */
function readRawResult(accountId: string): { ok: true; keys: StoredModelKeys } | { ok: false } {
  const store = storage()
  if (!store) return { ok: false }
  let raw: string | null
  try {
    raw = store.getItem(PREFIX + accountId)
  } catch {
    return { ok: false }
  }
  if (raw === null) return { ok: true, keys: {} }
  let stored: unknown
  try {
    stored = JSON.parse(raw)
  } catch {
    return { ok: true, keys: {} }
  }
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return { ok: true, keys: {} }
  const keys: StoredModelKeys = {}
  for (const [id, value] of Object.entries(stored)) {
    const entry = modelKeyEntrySchema.safeParse(value)
    if (entry.success && uuidSchema.safeParse(id).success) keys[id] = entry.data
  }
  return { ok: true, keys }
}

function syncLastSeenFromRaw(accountId: string, rawKeys: StoredModelKeys, meta: StoredKeyMetaMap): void {
  for (const [id, entry] of Object.entries(rawKeys)) {
    recordLastSeen(accountId, id, JSON.stringify(entry), meta[id]?.token ?? null)
  }
}

/**
 * Applies pending-removal suppression ONLY when exposing credentials or handing them to Studio
 * (never when constructing unrelated writes to `localStorage` — P4R6-5). Automatically clears
 * stale suppression entries when storage confirms deletion or holds a newer verified replacement.
 */
function filterSuppressed(accountId: string, rawKeys: StoredModelKeys, meta: StoredKeyMetaMap): StoredModelKeys {
  const state = pendingState.get(accountId)
  if (!state) return rawKeys
  // Prune any pending removal confirmed absent OR superseded by a newer verified cross-tab save.
  for (const [id, pending] of [...state.removals.entries()]) {
    const rawEntry = rawKeys[id]
    if (rawEntry === undefined || isPendingRemovalSuperseded(rawEntry, meta[id], pending)) {
      state.removals.delete(id)
    }
  }
  if (state.clearAll) {
    const clearAll = state.clearAll
    let hasUnsavedRaw = false
    for (const [id, entry] of Object.entries(rawKeys)) {
      if (state.verifiedSinceClear.has(id)) continue
      if (isClearSupersededForId(id, entry, meta[id], clearAll)) {
        state.verifiedSinceClear.add(id)
      } else {
        hasUnsavedRaw = true
      }
    }
    if (!hasUnsavedRaw) {
      state.clearAll = null
      state.verifiedSinceClear.clear()
    }
  }
  prunePendingState(accountId)
  const after = pendingState.get(accountId)
  if (!after) return rawKeys
  const keys: StoredModelKeys = {}
  for (const [id, entry] of Object.entries(rawKeys)) {
    if (after.removals.has(id)) continue
    if (after.clearAll && !after.verifiedSinceClear.has(id)) continue
    keys[id] = entry
  }
  return keys
}

function read(accountId: string): StoredModelKeys {
  const res = readRawResult(accountId)
  if (!res.ok) return {}
  const metaRes = readMetaResult(accountId)
  const meta = metaRes.ok ? metaRes.meta : {}
  syncLastSeenFromRaw(accountId, res.keys, meta)
  return filterSuppressed(accountId, res.keys, meta)
}

function writeRaw(accountId: string, keys: StoredModelKeys): boolean {
  const store = storage()
  if (!store) return false
  const storageKey = PREFIX + accountId
  try {
    if (Object.keys(keys).length === 0) {
      store.removeItem(storageKey)
      return store.getItem(storageKey) === null
    }
    store.setItem(storageKey, JSON.stringify(keys))
    const persistedRes = readRawResult(accountId)
    if (!persistedRes.ok) return false
    const persisted = persistedRes.keys
    const expectedIds = Object.keys(keys)
    const actualIds = Object.keys(persisted)
    if (actualIds.length !== expectedIds.length) return false
    for (const id of actualIds) {
      if (!Object.hasOwn(keys, id)) return false
    }
    for (const [id, entry] of Object.entries(keys)) {
      const actual = persisted[id]
      if (
        !actual ||
        actual.key !== entry.key ||
        actual.provider !== entry.provider ||
        actual.baseUrl !== entry.baseUrl
      ) {
        return false
      }
    }
    return true
  } catch {
    return false
  }
}

/** Returns true when `connectionId` still has an unverified local removal/replacement suppressed in memory. */
export function isModelKeySuppressed(accountId: string, connectionId: string): boolean {
  const state = pendingState.get(accountId)
  if (!state) return false
  const rawRes = readRawResult(accountId)
  if (rawRes.ok) {
    const metaRes = readMetaResult(accountId)
    const meta = metaRes.ok ? metaRes.meta : {}
    filterSuppressed(accountId, rawRes.keys, meta)
  }
  const after = pendingState.get(accountId)
  if (!after) return false
  if (after.removals.has(connectionId)) return true
  return after.clearAll !== null && !after.verifiedSinceClear.has(connectionId)
}

/** Returns all connection IDs whose local deletion failed and remains unverified in browser storage (P4R6-4). */
export function getPendingKeyRemovals(accountId: string): string[] {
  assertDefaultProviderConfigApiAllowed()
  const state = pendingState.get(accountId)
  if (!state) return []
  const rawRes = readRawResult(accountId)
  const metaRes = rawRes.ok ? readMetaResult(accountId) : { ok: false as const }
  const meta = metaRes.ok ? metaRes.meta : {}
  if (rawRes.ok) {
    filterSuppressed(accountId, rawRes.keys, meta)
  }
  const after = pendingState.get(accountId)
  if (!after) return []
  const ids = new Set<string>(after.removals.keys())
  if (after.clearAll && rawRes.ok) {
    for (const id of Object.keys(rawRes.keys)) {
      if (!after.verifiedSinceClear.has(id)) ids.add(id)
    }
  }
  return [...ids]
}

/**
 * Reconciles pending local deletions once browser storage recovers (P4R6-4).
 * Skips and clears any connection superseded by a newer verified cross-tab replacement (P4R6-5 / P4R6-10),
 * and deletes only still-stale raw entries from unfiltered storage, returning both reconciled and remaining IDs.
 */
export function reconcilePendingKeyRemovals(accountId: string): {
  reconciled: string[]
  remaining: string[]
} {
  assertDefaultProviderConfigApiAllowed()
  const state = pendingState.get(accountId)
  if (!state) return { reconciled: [], remaining: [] }
  const rawRes = readRawResult(accountId)
  if (!rawRes.ok) {
    return { reconciled: [], remaining: [...state.removals.keys()] }
  }
  const metaRes = readMetaResult(accountId)
  const meta = metaRes.ok ? metaRes.meta : {}
  const reconciled: string[] = []
  const remaining: string[] = []
  let currentRaw: StoredModelKeys = { ...rawRes.keys }

  if (state.clearAll) {
    const clearAll = state.clearAll
    const clearDeleteIds: string[] = []
    for (const [id, entry] of Object.entries(currentRaw)) {
      if (state.verifiedSinceClear.has(id)) continue
      if (isClearSupersededForId(id, entry, meta[id], clearAll)) {
        state.verifiedSinceClear.add(id)
        continue
      }
      clearDeleteIds.push(id)
    }
    if (clearDeleteIds.length === 0) {
      state.clearAll = null
      state.verifiedSinceClear.clear()
    } else {
      const nextRaw = { ...currentRaw }
      for (const id of clearDeleteIds) delete nextRaw[id]
      if (writeRaw(accountId, nextRaw)) {
        for (const id of clearDeleteIds) {
          recordMetaMutation(accountId, id, 'remove')
          clearLastSeen(accountId, id)
          bumpLocalEditGeneration(accountId, id, false)
          reconciled.push(id)
        }
        currentRaw = nextRaw
        state.clearAll = null
        state.verifiedSinceClear.clear()
      } else {
        for (const id of clearDeleteIds) remaining.push(id)
      }
    }
  }

  const deleteIds: string[] = []
  for (const [id, pending] of [...state.removals.entries()]) {
    const rawEntry = currentRaw[id]
    if (rawEntry === undefined) {
      state.removals.delete(id)
      clearLastSeen(accountId, id)
      reconciled.push(id)
      continue
    }
    if (isPendingRemovalSuperseded(rawEntry, meta[id], pending)) {
      state.removals.delete(id)
      continue
    }
    deleteIds.push(id)
  }

  if (deleteIds.length > 0) {
    const nextRaw = { ...currentRaw }
    for (const id of deleteIds) delete nextRaw[id]
    if (writeRaw(accountId, nextRaw)) {
      for (const id of deleteIds) {
        state.removals.delete(id)
        recordMetaMutation(accountId, id, 'remove')
        clearLastSeen(accountId, id)
        bumpLocalEditGeneration(accountId, id, false)
        if (!reconciled.includes(id)) reconciled.push(id)
      }
    } else {
      for (const id of deleteIds) {
        if (!remaining.includes(id)) remaining.push(id)
      }
    }
  }

  prunePendingState(accountId)
  return { reconciled, remaining }
}

/** Captures the current same-tab + cross-tab state when queueing a `{ [connectionId]: null }` handoff (P4R6-10). */
export function modelKeyRemovalToken(accountId: string, connectionId: string): ModelKeyRemovalToken {
  const localSaveGen = localSaveGenerations.get(accountId)?.get(connectionId) ?? 0
  const rawRes = readRawResult(accountId)
  const metaRes = readMetaResult(accountId)
  const rawEntry = rawRes.ok ? rawRes.keys[connectionId] : undefined
  const metaEntry = metaRes.ok ? metaRes.meta[connectionId] : undefined
  const pending = pendingState.get(accountId)?.removals.get(connectionId)
  const fallback = lastSeenSnapshots.get(accountId)?.get(connectionId)
  return {
    localSaveGen,
    sharedToken: metaEntry?.token ?? pending?.observedToken ?? fallback?.token ?? null,
    sharedOp: metaEntry?.op ?? (pending?.observedToken ? 'save' : null),
    observedRaw: rawEntry ? JSON.stringify(rawEntry) : (pending?.observedRaw ?? null),
    verifiedAbsent: rawRes.ok && rawEntry === undefined,
    queuedAt: Date.now(),
  }
}

/**
 * Returns true when a newer verified save (in this tab OR another tab via shared storage metadata)
 * has superseded the pending `{ [connectionId]: null }` handoff identified by `token` (P4R5-14 & P4R6-10).
 */
export function isModelKeyRemovalSuperseded(
  accountId: string,
  connectionId: string,
  token: ModelKeyRemovalToken,
): boolean {
  const currentLocalSaveGen = localSaveGenerations.get(accountId)?.get(connectionId) ?? 0
  if (currentLocalSaveGen > token.localSaveGen) return true

  const rawRes = readRawResult(accountId)
  if (!rawRes.ok) return false
  const rawEntry = rawRes.keys[connectionId]
  if (rawEntry === undefined) return false

  // If this removal had already verified absence from localStorage and a valid entry now exists,
  // another tab saved a replacement credential after our removal!
  if (token.verifiedAbsent) return true

  const metaRes = readMetaResult(accountId)
  const metaEntry = metaRes.ok ? metaRes.meta[connectionId] : undefined
  if (metaEntry?.op === 'save') {
    if (token.sharedToken !== null && metaEntry.token !== token.sharedToken) return true
    if (token.sharedToken === null && token.observedRaw === null && metaEntry.updatedAt > token.queuedAt) {
      return true
    }
  }
  if (token.observedRaw !== null && JSON.stringify(rawEntry) !== token.observedRaw) {
    return true
  }
  return false
}

export function storedModelKeys(accountId: string): StoredModelKeys {
  assertDefaultProviderConfigApiAllowed()
  return read(accountId)
}

export function modelKeyFor(accountId: string, connection: Addressed): string | null {
  assertDefaultProviderConfigApiAllowed()
  const entry = read(accountId)[connection.id]
  return entry && sameModelKeyAddress(entry, connection) ? entry.key : null
}

/**
 * Saves nothing for a key Studio would refuse (`modelKeySchema`); returns `true` only when the
 * write persisted and verified on read-back. Constructs writes from UNFILTERED raw storage so
 * saving an unrelated connection never erases another tab's replacement credential (P4R6-5).
 * When storage refuses or drops a replacement write, removes or suppresses only `connection.id`.
 */
export function saveModelKey(accountId: string, connection: Addressed, key: string): boolean {
  assertDefaultProviderConfigApiAllowed()
  const entry = modelKeyEntrySchema.safeParse({ provider: connection.provider, baseUrl: connection.baseUrl, key })
  if (!entry.success) return false
  const rawRes = readRawResult(accountId)
  if (!rawRes.ok) {
    recordPendingLocalRemoval(accountId, connection.id, null, null)
    return false
  }
  const metaRes = readMetaResult(accountId)
  const prevRaw = rawRes.keys[connection.id]
  const prevToken = metaRes.ok ? (metaRes.meta[connection.id]?.token ?? null) : null
  const nextRaw: StoredModelKeys = { ...rawRes.keys, [connection.id]: entry.data }
  if (writeRaw(accountId, nextRaw)) {
    clearPendingRemovalForId(accountId, connection.id, true)
    const token = recordMetaMutation(accountId, connection.id, 'save')
    recordLastSeen(accountId, connection.id, JSON.stringify(entry.data), token)
    bumpLocalEditGeneration(accountId, connection.id, true)
    return true
  }
  if (prevRaw !== undefined) {
    const withoutStale = { ...rawRes.keys }
    delete withoutStale[connection.id]
    if (writeRaw(accountId, withoutStale)) {
      clearPendingRemovalForId(accountId, connection.id, false)
      recordMetaMutation(accountId, connection.id, 'remove')
      clearLastSeen(accountId, connection.id)
      return false
    }
  }
  recordPendingLocalRemoval(accountId, connection.id, prevRaw ? JSON.stringify(prevRaw) : null, prevToken)
  return false
}

export function removeModelKey(accountId: string, connectionId: string): boolean {
  assertDefaultProviderConfigApiAllowed()
  const rawRes = readRawResult(accountId)
  if (!rawRes.ok) {
    recordPendingLocalRemoval(accountId, connectionId, null, null)
    bumpLocalEditGeneration(accountId, connectionId, false)
    return false
  }
  const metaRes = readMetaResult(accountId)
  const prevRaw = rawRes.keys[connectionId]
  const prevToken = metaRes.ok ? (metaRes.meta[connectionId]?.token ?? null) : null
  if (prevRaw === undefined) {
    clearPendingRemovalForId(accountId, connectionId, false)
    recordMetaMutation(accountId, connectionId, 'remove')
    clearLastSeen(accountId, connectionId)
    bumpLocalEditGeneration(accountId, connectionId, false)
    return true
  }
  const nextRaw = { ...rawRes.keys }
  delete nextRaw[connectionId]
  if (writeRaw(accountId, nextRaw)) {
    clearPendingRemovalForId(accountId, connectionId, false)
    recordMetaMutation(accountId, connectionId, 'remove')
    clearLastSeen(accountId, connectionId)
    bumpLocalEditGeneration(accountId, connectionId, false)
    return true
  }
  recordPendingLocalRemoval(accountId, connectionId, JSON.stringify(prevRaw), prevToken)
  bumpLocalEditGeneration(accountId, connectionId, false)
  return false
}

/** Drops the keys of connections that are gone, re-addressed or keyless, and returns their IDs. */
export function retainModelKeys(
  accountId: string,
  connections: readonly (Addressed & { hasKey: boolean })[],
): string[] {
  assertDefaultProviderConfigApiAllowed()
  const rawRes = readRawResult(accountId)
  if (!rawRes.ok) return []
  const metaRes = readMetaResult(accountId)
  const meta = metaRes.ok ? metaRes.meta : {}
  const current = new Map(connections.filter(({ hasKey }) => hasKey).map((connection) => [connection.id, connection]))
  const visible = filterSuppressed(accountId, rawRes.keys, meta)
  const dropped = Object.entries(visible)
    .filter(([id, entry]) => {
      const connection = current.get(id)
      return !connection || !sameModelKeyAddress(entry, connection)
    })
    .map(([id]) => id)
  if (dropped.length === 0) return []
  const nextRaw = { ...rawRes.keys }
  for (const id of dropped) delete nextRaw[id]
  if (writeRaw(accountId, nextRaw)) {
    for (const id of dropped) {
      clearPendingRemovalForId(accountId, id, false)
      recordMetaMutation(accountId, id, 'remove')
      clearLastSeen(accountId, id)
    }
  } else {
    for (const id of dropped) {
      const entry = rawRes.keys[id]
      recordPendingLocalRemoval(accountId, id, entry ? JSON.stringify(entry) : null, meta[id]?.token ?? null)
    }
  }
  for (const id of dropped) bumpLocalEditGeneration(accountId, id, false)
  return dropped
}

export function clearModelKeys(accountId: string): boolean {
  assertDefaultProviderConfigApiAllowed()
  const rawRes = readRawResult(accountId)
  const metaRes = rawRes.ok ? readMetaResult(accountId) : { ok: false as const }
  const meta = metaRes.ok ? metaRes.meta : {}
  const ok = writeRaw(accountId, {})
  if (ok) {
    removeMetaStorage(accountId)
    pendingState.delete(accountId)
    clearLastSeen(accountId)
    const knownIds = new Set<string>([
      ...(rawRes.ok ? Object.keys(rawRes.keys) : []),
      ...(localEditGenerations.get(accountId)?.keys() ?? []),
    ])
    for (const id of knownIds) bumpLocalEditGeneration(accountId, id, false)
    return true
  }
  const state = getOrCreatePendingState(accountId)
  const observedById = new Map<string, { raw: string; token: string | null }>()
  if (rawRes.ok) {
    for (const [id, entry] of Object.entries(rawRes.keys)) {
      observedById.set(id, { raw: JSON.stringify(entry), token: meta[id]?.token ?? null })
      bumpLocalEditGeneration(accountId, id, false)
    }
  } else {
    const cached = lastSeenSnapshots.get(accountId)
    if (cached) {
      for (const [id, snap] of cached.entries()) {
        observedById.set(id, { raw: snap.raw, token: snap.token })
      }
    }
  }
  state.clearAll = { failedAt: Date.now(), observedById }
  state.verifiedSinceClear.clear()
  return false
}
