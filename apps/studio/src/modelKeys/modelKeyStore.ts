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

// Tracks stale entries that remained readable in storage after a failed save or remove so a
// subsequent read or handoff never treats an unreplaced/unremoved credential as persisted.
const suppressedStaleEntries = new Map<string, Map<string, string>>()

function recordSuppressedStale(accountId: string, connectionId: string, entry: StoredModelKeys[string] | undefined): void {
  if (!entry) return
  let map = suppressedStaleEntries.get(accountId)
  if (!map) {
    map = new Map()
    suppressedStaleEntries.set(accountId, map)
  }
  map.set(connectionId, JSON.stringify(entry))
}

function clearSuppressedStale(accountId: string, connectionId?: string): void {
  if (connectionId === undefined) {
    suppressedStaleEntries.delete(accountId)
    return
  }
  const map = suppressedStaleEntries.get(accountId)
  if (!map) return
  map.delete(connectionId)
  if (map.size === 0) suppressedStaleEntries.delete(accountId)
}

/**
 * Each entry is read on its own, so one unreadable entry hides only itself and the next write keeps the others. Only
 * entries `PUT /api/model-keys` accepts are read: a connection ID that is not a UUID would make Studio refuse them all.
 */
function readRaw(accountId: string): StoredModelKeys {
  let stored: unknown
  try {
    stored = JSON.parse(storage()?.getItem(PREFIX + accountId) ?? '{}')
  } catch {
    return {}
  }
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return {}
  const keys: StoredModelKeys = {}
  for (const [id, value] of Object.entries(stored)) {
    const entry = modelKeyEntrySchema.safeParse(value)
    if (entry.success && uuidSchema.safeParse(id).success) keys[id] = entry.data
  }
  return keys
}

function read(accountId: string): StoredModelKeys {
  const raw = readRaw(accountId)
  const suppressed = suppressedStaleEntries.get(accountId)
  if (!suppressed || suppressed.size === 0) return raw
  const keys: StoredModelKeys = {}
  for (const [id, entry] of Object.entries(raw)) {
    if (suppressed.get(id) === JSON.stringify(entry)) continue
    keys[id] = entry
  }
  return keys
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
    const persisted = readRaw(accountId)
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
 * write, any stale previous entry for that connection is removed (or suppressed if read-only) so
 * subsequent handoffs never transmit the previous credential.
 */
export function saveModelKey(accountId: string, connection: Addressed, key: string): boolean {
  assertDefaultProviderConfigApiAllowed()
  const entry = modelKeyEntrySchema.safeParse({ provider: connection.provider, baseUrl: connection.baseUrl, key })
  if (!entry.success) return false
  const existing = read(accountId)
  if (write(accountId, { ...existing, [connection.id]: entry.data })) {
    clearSuppressedStale(accountId, connection.id)
    return true
  }
  if (connection.id in existing) {
    const withoutStale = { ...existing }
    delete withoutStale[connection.id]
    write(accountId, withoutStale)
  }
  recordSuppressedStale(accountId, connection.id, readRaw(accountId)[connection.id])
  return false
}

export function removeModelKey(accountId: string, connectionId: string): boolean {
  assertDefaultProviderConfigApiAllowed()
  const keys = read(accountId)
  delete keys[connectionId]
  const ok = write(accountId, keys)
  if (ok) {
    clearSuppressedStale(accountId, connectionId)
    return true
  }
  recordSuppressedStale(accountId, connectionId, readRaw(accountId)[connectionId])
  return false
}

/** Drops the keys of connections that are gone, re-addressed or keyless, and returns their IDs. */
export function retainModelKeys(
  accountId: string,
  connections: readonly (Addressed & { hasKey: boolean })[],
): string[] {
  assertDefaultProviderConfigApiAllowed()
  const current = new Map(connections.filter(({ hasKey }) => hasKey).map((connection) => [connection.id, connection]))
  const keys = read(accountId)
  const dropped = Object.entries(keys)
    .filter(([id, entry]) => {
      const connection = current.get(id)
      return !connection || !sameModelKeyAddress(entry, connection)
    })
    .map(([id]) => id)
  if (dropped.length === 0) return []
  for (const id of dropped) delete keys[id]
  if (!write(accountId, keys)) {
    const stillPresent = readRaw(accountId)
    for (const id of dropped) recordSuppressedStale(accountId, id, stillPresent[id])
  }
  return dropped
}

export function clearModelKeys(accountId: string): boolean {
  assertDefaultProviderConfigApiAllowed()
  const ok = write(accountId, {})
  if (ok) {
    clearSuppressedStale(accountId)
    return true
  }
  const stillPresent = readRaw(accountId)
  for (const [id, entry] of Object.entries(stillPresent)) recordSuppressedStale(accountId, id, entry)
  return false
}
