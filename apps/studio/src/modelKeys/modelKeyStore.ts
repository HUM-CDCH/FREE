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
type StoredModelKeys = Record<string, z.infer<typeof modelKeyEntrySchema>>
type Addressed = Pick<ModelConnection, 'id' | 'provider' | 'baseUrl'>

function storage(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

type AccountSuppression = {
  /** True when `clearModelKeys(accountId)` could not verify deletion in storage. */
  all: boolean
  /** Connection IDs whose removal or failed replacement could not be verified in storage. */
  ids: Set<string>
  /** Connection IDs that received a verified save after `all` became true. */
  verifiedSinceClear: Set<string>
}

// Tracks connection IDs whose removal or failed replacement could not be verified in browser
// storage (even when storage threw on reads too), so a later read or handoff never resurrects
// an unremoved/unreplaced credential until storage confirms deletion or a verified save succeeds.
const suppressedState = new Map<string, AccountSuppression>()

// Monotonically increasing edit generation per (accountId, connectionId), bumped on every
// verified save or removal so stale failed removal handoffs cannot supersede newer edits.
const editGenerations = new Map<string, Map<string, number>>()
let nextEditGeneration = 0

function bumpEditGeneration(accountId: string, connectionId: string): number {
  nextEditGeneration += 1
  let map = editGenerations.get(accountId)
  if (!map) {
    map = new Map()
    editGenerations.set(accountId, map)
  }
  map.set(connectionId, nextEditGeneration)
  return nextEditGeneration
}

/** Monotonic edit generation for `(accountId, connectionId)`, bumped on every verified save or removal. */
export function modelKeyEditGeneration(accountId: string, connectionId: string): number {
  return editGenerations.get(accountId)?.get(connectionId) ?? 0
}

/** Returns true when `connectionId` still has an unverified local removal/replacement suppressed in memory. */
export function isModelKeySuppressed(accountId: string, connectionId: string): boolean {
  const state = suppressedState.get(accountId)
  if (!state) return false
  if (state.ids.has(connectionId)) return true
  return state.all && !state.verifiedSinceClear.has(connectionId)
}

function getOrCreateSuppression(accountId: string): AccountSuppression {
  let state = suppressedState.get(accountId)
  if (!state) {
    state = { all: false, ids: new Set(), verifiedSinceClear: new Set() }
    suppressedState.set(accountId, state)
  }
  return state
}

function pruneSuppression(accountId: string): void {
  const state = suppressedState.get(accountId)
  if (state && !state.all && state.ids.size === 0) {
    suppressedState.delete(accountId)
  }
}

function suppressConnection(accountId: string, connectionId: string): void {
  const state = getOrCreateSuppression(accountId)
  state.ids.add(connectionId)
  state.verifiedSinceClear.delete(connectionId)
}

function clearSuppressedConnection(accountId: string, connectionId: string, verifiedSave = false): void {
  const state = suppressedState.get(accountId)
  if (!state) return
  state.ids.delete(connectionId)
  if (verifiedSave && state.all) {
    state.verifiedSinceClear.add(connectionId)
  }
  pruneSuppression(accountId)
}

function clearConfirmedAbsentSuppressed(accountId: string, rawKeys: StoredModelKeys): void {
  const state = suppressedState.get(accountId)
  if (!state) return
  for (const id of [...state.ids]) {
    if (!Object.hasOwn(rawKeys, id)) {
      state.ids.delete(id)
    }
  }
  if (state.all) {
    const hasUnsavedRaw = Object.keys(rawKeys).some((id) => !state.verifiedSinceClear.has(id))
    if (!hasUnsavedRaw) {
      state.all = false
      state.verifiedSinceClear.clear()
    }
  }
  pruneSuppression(accountId)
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

function filterSuppressed(accountId: string, rawKeys: StoredModelKeys): StoredModelKeys {
  const state = suppressedState.get(accountId)
  if (!state) return rawKeys
  clearConfirmedAbsentSuppressed(accountId, rawKeys)
  const after = suppressedState.get(accountId)
  if (!after) return rawKeys
  const keys: StoredModelKeys = {}
  for (const [id, entry] of Object.entries(rawKeys)) {
    if (after.ids.has(id)) continue
    if (after.all && !after.verifiedSinceClear.has(id)) continue
    keys[id] = entry
  }
  return keys
}

function read(accountId: string): StoredModelKeys {
  const res = readRawResult(accountId)
  if (!res.ok) return {}
  return filterSuppressed(accountId, res.keys)
}

function write(accountId: string, keys: StoredModelKeys): boolean {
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
 * write persisted and verified on read-back. When browser storage refuses or drops a replacement
 * write, any stale previous entry for that connection is removed (or unconditionally suppressed
 * if storage is read-only or unreadable) so subsequent handoffs never transmit the previous credential.
 */
export function saveModelKey(accountId: string, connection: Addressed, key: string): boolean {
  assertDefaultProviderConfigApiAllowed()
  const entry = modelKeyEntrySchema.safeParse({ provider: connection.provider, baseUrl: connection.baseUrl, key })
  if (!entry.success) return false
  const rawRes = readRawResult(accountId)
  if (!rawRes.ok) {
    suppressConnection(accountId, connection.id)
    return false
  }
  const existing = filterSuppressed(accountId, rawRes.keys)
  const next = { ...existing, [connection.id]: entry.data }
  if (write(accountId, next)) {
    clearSuppressedConnection(accountId, connection.id, true)
    clearConfirmedAbsentSuppressed(accountId, next)
    bumpEditGeneration(accountId, connection.id)
    return true
  }
  if (Object.hasOwn(rawRes.keys, connection.id)) {
    const withoutStale = { ...existing }
    delete withoutStale[connection.id]
    if (write(accountId, withoutStale)) {
      clearSuppressedConnection(accountId, connection.id, false)
      clearConfirmedAbsentSuppressed(accountId, withoutStale)
      return false
    }
  }
  suppressConnection(accountId, connection.id)
  return false
}

export function removeModelKey(accountId: string, connectionId: string): boolean {
  assertDefaultProviderConfigApiAllowed()
  const rawRes = readRawResult(accountId)
  if (!rawRes.ok) {
    suppressConnection(accountId, connectionId)
    bumpEditGeneration(accountId, connectionId)
    return false
  }
  if (!Object.hasOwn(rawRes.keys, connectionId)) {
    clearSuppressedConnection(accountId, connectionId, false)
    bumpEditGeneration(accountId, connectionId)
    return true
  }
  const keys = filterSuppressed(accountId, rawRes.keys)
  delete keys[connectionId]
  const ok = write(accountId, keys)
  if (ok) {
    clearSuppressedConnection(accountId, connectionId, false)
    clearConfirmedAbsentSuppressed(accountId, keys)
    bumpEditGeneration(accountId, connectionId)
    return true
  }
  suppressConnection(accountId, connectionId)
  bumpEditGeneration(accountId, connectionId)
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
  const current = new Map(connections.filter(({ hasKey }) => hasKey).map((connection) => [connection.id, connection]))
  const keys = filterSuppressed(accountId, rawRes.keys)
  const dropped = Object.entries(keys)
    .filter(([id, entry]) => {
      const connection = current.get(id)
      return !connection || !sameModelKeyAddress(entry, connection)
    })
    .map(([id]) => id)
  if (dropped.length === 0) return []
  for (const id of dropped) delete keys[id]
  if (write(accountId, keys)) {
    clearConfirmedAbsentSuppressed(accountId, keys)
  } else {
    for (const id of dropped) suppressConnection(accountId, id)
  }
  for (const id of dropped) bumpEditGeneration(accountId, id)
  return dropped
}

export function clearModelKeys(accountId: string): boolean {
  assertDefaultProviderConfigApiAllowed()
  const rawRes = readRawResult(accountId)
  const ok = write(accountId, {})
  if (ok) {
    suppressedState.delete(accountId)
    const knownIds = new Set<string>([
      ...(rawRes.ok ? Object.keys(rawRes.keys) : []),
      ...(editGenerations.get(accountId)?.keys() ?? []),
    ])
    for (const id of knownIds) bumpEditGeneration(accountId, id)
    return true
  }
  const state = getOrCreateSuppression(accountId)
  state.all = true
  state.verifiedSinceClear.clear()
  if (rawRes.ok) {
    for (const id of Object.keys(rawRes.keys)) {
      state.ids.add(id)
      bumpEditGeneration(accountId, id)
    }
  }
  return false
}
