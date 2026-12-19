import type { z } from 'zod'
import { uuidSchema, type ModelConnection } from '../../shared/modelConnection.contract'
import {
  compareModelKeyRevisions,
  modelKeyEntrySchema,
  modelKeyRevisionSchema,
  sameModelKeyAddress,
} from '../../shared/modelKeys.contract'
import { assertDefaultProviderConfigApiAllowed } from '../providerConfigGuard'

/**
 * This browser's keys for one Researcher Account, each stored in its own per-connection slot
 * (`free.modelKey.v2:<accountId>:<connectionId>`) bound to a connection's ID, provider, API base,
 * and monotonic cross-tab revision (`rev`). Per-connection slots eliminate cross-tab whole-account
 * read-modify-write races (P4R7-6). Legacy `free.modelKeys.v1:<accountId>` blobs are still read as
 * fallback and migrated per-slot without touching unrelated connections.
 */
const ENTRY_PREFIX = 'free.modelKey.v2:'
const LEGACY_PREFIX = 'free.modelKeys.v1:'
const CLEAR_PENDING_PREFIX = 'free.modelKeys.clearPending.v1:'
const LEGACY_REV = '000000000000000:000000000000:legacy'

type StoredModelKeyEntry = z.infer<typeof modelKeyEntrySchema>
type StoredModelKeys = Record<string, StoredModelKeyEntry>
type Addressed = Pick<ModelConnection, 'id' | 'provider' | 'baseUrl'>

type StoredV2KeyRecord = StoredModelKeyEntry & {
  kind: 'key'
  rev: string
}

type StoredV2TombstoneRecord = {
  kind: 'tombstone'
  rev: string
}

type StoredV2Record = StoredV2KeyRecord | StoredV2TombstoneRecord

type PendingLocalRemoval = {
  /** Exact JSON of the key entry observed when removal failed (or last seen before storage failed), or null if never observed. */
  observedRaw: string | null
  /** Exact cross-tab revision observed when removal failed (or last seen before storage failed), or null if never observed. */
  observedRev: string | null
  /**
   * Distinct removal revision allocated when this removal started: strictly newer than `observedRev` (never reusing
   * it — P4R8-6), or taken at the failure when nothing was observed.
   */
  removalRev: string
  /** Number of handoff tokens already issued for this unresolved removal (preserves retry deferral across Apply retries — P4R8-8). */
  handoffCount: number
  /** Wall-clock ms when removal failed (fallback guard when storage was unreadable before any observation). */
  failedAt: number
}

type PendingAccountClear = {
  failedAt: number
  observedById: Map<string, { raw: string | null; rev: string | null }>
}

type AccountPendingState = {
  /** Per-connection failed local removals/replacements tracked outside mounted UI state (P4R6-4). */
  removals: Map<string, PendingLocalRemoval>
  /** Set when `clearModelKeys(accountId)` could not verify deletion in storage. */
  clearAll: PendingAccountClear | null
  /** Connection IDs that received a verified save in this tab after `clearAll` was recorded. */
  verifiedSinceClear: Set<string>
}

export type ModelKeyRemovalCheck = 'current' | 'superseded' | 'unavailable'

export type ModelKeyRemovalToken = {
  /** Same-tab monotonic verified-save counter when the removal handoff was queued. */
  localSaveGen: number
  /**
   * Cross-tab revision to send on `PUT /api/model-keys` (`tombstone.rev` or distinct `removalRev`), or `null` when this
   * browser holds no key, tombstone or pending removal for the connection (Studio then keeps any versioned key — P4R8-8).
   */
  revision: string | null
  /** Exact live-key revision observed in storage when queued (distinguishes the still-undeleted old key from a Tab B replacement). */
  observedRevision: string | null
  /** Raw serialized credential observed in storage when queued (`null` if absent/tombstone/unreadable). */
  observedRaw: string | null
  /** True when `connectionId` had no live key in storage (tombstone or absent) when the removal was queued. */
  verifiedAbsent: boolean
  /** Wall-clock ms when the removal handoff was queued. */
  queuedAt: number
  /** Number of server handoff attempts already made/issued for this removal (used to defer unverifiable retries — P4R7-8 & P4R8-8). */
  attempts: number
}

/** Storage key for one connection's isolated v2 slot (`free.modelKey.v2:<accountId>:<connectionId>`). */
export function modelKeyStorageSlot(accountId: string, connectionId: string): string {
  return `${ENTRY_PREFIX}${accountId}:${connectionId}`
}

function storage(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

function sessionStore(): Storage | null {
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}

type PersistedClearMarker = {
  failedAt: number
  observedRevs: Record<string, string | null>
}

function persistClearPendingMarker(accountId: string, clearAll: PendingAccountClear): void {
  const observedRevs: Record<string, string | null> = {}
  for (const [id, entry] of clearAll.observedById.entries()) {
    observedRevs[id] = entry.rev
  }
  const serialized = JSON.stringify({ failedAt: clearAll.failedAt, observedRevs })
  const key = CLEAR_PENDING_PREFIX + accountId
  try {
    sessionStore()?.setItem(key, serialized)
  } catch {
    // Best-effort fallback storage for navigation survival.
  }
  try {
    storage()?.setItem(key, serialized)
  } catch {
    // Best-effort local storage persistence.
  }
}

function removePersistedClearPendingMarker(accountId: string): void {
  const key = CLEAR_PENDING_PREFIX + accountId
  try {
    sessionStore()?.removeItem(key)
  } catch {
    // Ignore optional storage failure.
  }
  try {
    storage()?.removeItem(key)
  } catch {
    // Ignore optional storage failure.
  }
}

function readPersistedClearPendingMarker(accountId: string): PersistedClearMarker | null {
  const key = CLEAR_PENDING_PREFIX + accountId
  for (const store of [sessionStore(), storage()]) {
    if (!store) continue
    let raw: string | null
    try {
      raw = store.getItem(key)
    } catch {
      continue
    }
    if (!raw) continue
    try {
      const parsed = JSON.parse(raw) as Partial<PersistedClearMarker>
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        typeof parsed.failedAt !== 'number' ||
        !Number.isSafeInteger(parsed.failedAt) ||
        parsed.failedAt < 0
      ) {
        continue
      }
      const observedRevs: Record<string, string | null> = {}
      if (parsed.observedRevs && typeof parsed.observedRevs === 'object' && !Array.isArray(parsed.observedRevs)) {
        for (const [id, rev] of Object.entries(parsed.observedRevs)) {
          if (!uuidSchema.safeParse(id).success) continue
          if (rev === null) {
            observedRevs[id] = null
          } else if (typeof rev === 'string' && modelKeyRevisionSchema.safeParse(rev).success) {
            observedRevs[id] = rev
          }
        }
      }
      return { failedAt: parsed.failedAt, observedRevs }
    } catch {
      continue
    }
  }
  return null
}

function hydratePersistedClearAll(accountId: string): void {
  const existing = pendingState.get(accountId)
  if (existing?.clearAll) return
  const marker = readPersistedClearPendingMarker(accountId)
  if (!marker) return
  const state = getOrCreatePendingState(accountId)
  const observedById = new Map<string, { raw: string | null; rev: string | null }>()
  for (const [id, rev] of Object.entries(marker.observedRevs)) {
    observedById.set(id, { raw: null, rev })
  }
  state.clearAll = { failedAt: marker.failedAt, observedById }
}

const inProcessSlotLocks = new Map<string, Promise<unknown>>()

/**
 * Serializes cross-tab read-modify-write operations for `(accountId, connectionId)` via Web Locks
 * when available, falling back to an in-process per-slot promise queue (H4).
 */
export async function withModelKeyLock<T>(
  accountId: string,
  connectionId: string,
  fn: () => Promise<T> | T,
): Promise<T> {
  const lockName = `free.modelKey.lock:${accountId}:${connectionId}`
  if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
    return navigator.locks.request(lockName, () => Promise.resolve(fn()))
  }
  const previous = inProcessSlotLocks.get(lockName) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const queued = previous.then(() => gate)
  inProcessSlotLocks.set(lockName, queued)
  await previous
  try {
    return await fn()
  } finally {
    release()
    if (inProcessSlotLocks.get(lockName) === queued) {
      inProcessSlotLocks.delete(lockName)
    }
  }
}

function nextNonce(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function parseRevParts(rev: string | null | undefined): { ts: number; seq: number } {
  if (!rev) return { ts: 0, seq: 0 }
  const parts = rev.split(':')
  const ts = Number(parts[0])
  const seq = Number(parts[1])
  if (!Number.isSafeInteger(ts) || ts < 0 || !Number.isSafeInteger(seq) || seq < 0) {
    return { ts: 0, seq: 0 }
  }
  return { ts, seq }
}

function makeNextRev(prevRev: string | null | undefined): string {
  const prev = parseRevParts(prevRev)
  const ts = Math.max(Date.now(), prev.ts)
  const seq = ts === prev.ts ? prev.seq + 1 : 0
  return `${String(ts).padStart(15, '0')}:${String(seq).padStart(12, '0')}:${nextNonce()}`
}

function entryOf(record: StoredV2KeyRecord): StoredModelKeyEntry {
  return { provider: record.provider, baseUrl: record.baseUrl, key: record.key }
}

function parseV2Record(raw: string): StoredV2Record | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const rec = parsed as Record<string, unknown>
  const revParsed = modelKeyRevisionSchema.safeParse(rec.rev)
  if (!revParsed.success) return null
  if (rec.kind === 'tombstone') {
    return { kind: 'tombstone', rev: revParsed.data }
  }
  if (rec.kind === 'key') {
    const entry = modelKeyEntrySchema.safeParse({
      provider: rec.provider,
      baseUrl: rec.baseUrl,
      key: rec.key,
    })
    if (!entry.success) return null
    return { kind: 'key', ...entry.data, rev: revParsed.data }
  }
  return null
}

function parseLegacyBlob(raw: string): StoredModelKeys {
  let stored: unknown
  try {
    stored = JSON.parse(raw)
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

// Module-level pending local removals & suppression state (survives closing/reopening Configure models — P4R6-4).
const pendingState = new Map<string, AccountPendingState>()
// Last observed raw entry + cross-tab revision per (accountId, connectionId) while storage was readable.
const lastSeenSnapshots = new Map<string, Map<string, { raw: string; rev: string | null }>>()
// Last removal tombstone revision written or attempted per (accountId, connectionId), preserving revision fencing
// even when QuotaExceededError frees the slot via removeItem without space to persist the tombstone record.
const lastTombstoneRevs = new Map<string, Map<string, string>>()
// Reconciled tombstone connection IDs whose newer tombstone revision has not yet been handed off to Studio (P4R8-6).
const unpropagatedTombstones = new Map<string, Set<string>>()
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

function recordLastSeen(accountId: string, connectionId: string, raw: string, rev: string | null): void {
  let map = lastSeenSnapshots.get(accountId)
  if (!map) {
    map = new Map()
    lastSeenSnapshots.set(accountId, map)
  }
  map.set(connectionId, { raw, rev })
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

function recordLastTombstoneRev(accountId: string, connectionId: string, rev: string): void {
  let map = lastTombstoneRevs.get(accountId)
  if (!map) {
    map = new Map()
    lastTombstoneRevs.set(accountId, map)
  }
  map.set(connectionId, rev)
}

function clearLastTombstoneRev(accountId: string, connectionId?: string): void {
  if (connectionId === undefined) {
    lastTombstoneRevs.delete(accountId)
    return
  }
  const map = lastTombstoneRevs.get(accountId)
  if (!map) return
  map.delete(connectionId)
  if (map.size === 0) lastTombstoneRevs.delete(accountId)
}

function markTombstoneUnpropagated(accountId: string, connectionId: string): void {
  let set = unpropagatedTombstones.get(accountId)
  if (!set) {
    set = new Set()
    unpropagatedTombstones.set(accountId, set)
  }
  set.add(connectionId)
}

function clearUnpropagatedTombstone(accountId: string, connectionId?: string): void {
  if (connectionId === undefined) {
    unpropagatedTombstones.delete(accountId)
    return
  }
  const set = unpropagatedTombstones.get(accountId)
  if (!set) return
  set.delete(connectionId)
  if (set.size === 0) unpropagatedTombstones.delete(accountId)
}

/** Drains connection IDs whose reconciled tombstone revision still needs to be handed off to Studio (P4R8-6). */
export function drainReconciledTombstoneIds(accountId: string): string[] {
  const set = unpropagatedTombstones.get(accountId)
  if (!set || set.size === 0) return []
  const ids = [...set]
  unpropagatedTombstones.delete(accountId)
  return ids
}

function maxRev(a: string | null | undefined, b: string | null | undefined): string | null {
  if (!a) return b ?? null
  if (!b) return a
  return compareModelKeyRevisions(a, b) >= 0 ? a : b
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
  observedRev: string | null,
  explicitRemovalRev?: string,
): void {
  const state = getOrCreatePendingState(accountId)
  const existing = state.removals.get(connectionId)
  const fallback = lastSeenSnapshots.get(accountId)?.get(connectionId)
  const nextObservedRaw = observedRaw ?? existing?.observedRaw ?? fallback?.raw ?? null
  const nextObservedRev = observedRev ?? existing?.observedRev ?? fallback?.rev ?? null
  const samePending =
    existing !== undefined &&
    existing.observedRaw === nextObservedRaw &&
    existing.observedRev === nextObservedRev
  // P4R8-6: Whenever we know the old key's revision, allocate a strictly newer distinct removal revision
  // so a failed local removal never reuses the credential's own revision R on Studio's cache.
  // With no observation at all (storage unreadable since this page loaded), the revision is taken at the failure:
  // Studio refuses an unversioned removal once it holds a versioned key (P4R8-8), so a null here would leave the
  // removed key in use. Reconciliation removes exactly the stored keys saved before `failedAt`; this revision makes
  // Studio order the removal the same way, so a key saved after it, in any tab, still wins. Retries are deferred by
  // `handoffCount`, not by the revision, and an Apply retry reuses this revision (`samePending`).
  const nextRemovalRev =
    explicitRemovalRev ?? (samePending ? existing.removalRev : null) ?? makeNextRev(nextObservedRev)
  const nextFailedAt = samePending ? existing.failedAt : parseRevParts(nextRemovalRev).ts
  state.removals.set(connectionId, {
    observedRaw: nextObservedRaw,
    observedRev: nextObservedRev,
    removalRev: nextRemovalRev,
    handoffCount: samePending ? existing.handoffCount : 0,
    failedAt: nextFailedAt,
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

function readSingleV2Result(
  accountId: string,
  connectionId: string,
): { ok: true; record: StoredV2Record | null } | { ok: false } {
  const store = storage()
  if (!store) return { ok: false }
  let raw: string | null
  try {
    raw = store.getItem(modelKeyStorageSlot(accountId, connectionId))
  } catch {
    return { ok: false }
  }
  if (raw === null) return { ok: true, record: null }
  return { ok: true, record: parseV2Record(raw) }
}

function readLegacyBlobResult(
  accountId: string,
): { ok: true; keys: StoredModelKeys; exists: boolean } | { ok: false } {
  const store = storage()
  if (!store) return { ok: false }
  let raw: string | null
  try {
    raw = store.getItem(LEGACY_PREFIX + accountId)
  } catch {
    return { ok: false }
  }
  if (raw === null) return { ok: true, keys: {}, exists: false }
  return { ok: true, keys: parseLegacyBlob(raw), exists: true }
}

/** Reads the effective record for a single connection (`v2` slot shadows legacy `v1` blob). */
function readEffectiveSingleResult(
  accountId: string,
  connectionId: string,
): { ok: true; record: StoredV2Record | null; fromLegacy: boolean } | { ok: false } {
  const v2Res = readSingleV2Result(accountId, connectionId)
  if (!v2Res.ok) return { ok: false }
  if (v2Res.record !== null) {
    return { ok: true, record: v2Res.record, fromLegacy: false }
  }
  const legacyRes = readLegacyBlobResult(accountId)
  if (!legacyRes.ok) return { ok: false }
  const legacyEntry = legacyRes.keys[connectionId]
  if (!legacyEntry) return { ok: true, record: null, fromLegacy: false }
  return {
    ok: true,
    record: { kind: 'key', ...legacyEntry, rev: LEGACY_REV },
    fromLegacy: true,
  }
}

function isQuotaExceeded(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'QuotaExceededError' || error.name === 'NS_ERROR_DOM_QUOTA_REACHED')
  )
}

type WriteV2Outcome =
  | { status: 'ok' }
  | { status: 'superseded'; observed: StoredV2Record }
  | { status: 'quota' }
  | { status: 'error' }

/**
 * Writes and verifies ONLY `connectionId`'s own v2 slot (zero read-modify-write of sibling connections — P4R7-6).
 * If readback reveals a DIFFERENT valid v2 revision (written concurrently by another tab — P4R8-4), returns
 * `{ status: 'superseded', observed }` so callers never destroy the concurrent tab's write.
 */
function writeSingleV2Outcome(
  accountId: string,
  connectionId: string,
  record: StoredV2Record,
  expectedPrevRev?: string | null,
): WriteV2Outcome {
  const store = storage()
  if (!store) return { status: 'error' }
  const key = modelKeyStorageSlot(accountId, connectionId)
  // H4: Pre-write CAS check prevents overwriting a concurrent tab that committed between our
  // initial read and setItem (even when the concurrent writer committed a strictly newer revision).
  const before = readSingleV2Result(accountId, connectionId)
  if (!before.ok) return { status: 'error' }
  if (before.record !== null) {
    if (
      (expectedPrevRev !== undefined && before.record.rev !== expectedPrevRev) ||
      compareModelKeyRevisions(before.record.rev, record.rev) >= 0
    ) {
      return { status: 'superseded', observed: before.record }
    }
  }
  try {
    store.setItem(key, JSON.stringify(record))
    const verified = readSingleV2Result(accountId, connectionId)
    if (!verified.ok || !verified.record) return { status: 'error' }
    if (verified.record.kind === record.kind && verified.record.rev === record.rev) {
      if (record.kind === 'key' && verified.record.kind === 'key') {
        return verified.record.key === record.key &&
          verified.record.provider === record.provider &&
          verified.record.baseUrl === record.baseUrl
          ? { status: 'ok' }
          : { status: 'error' }
      }
      return { status: 'ok' }
    }
    // P4R8-4: Readback found a valid v2 record with a revision that is neither what we attempted nor the
    // prior revision we observed -> another tab concurrently committed to this exact slot!
    if (verified.record.rev !== expectedPrevRev) {
      return { status: 'superseded', observed: verified.record }
    }
    return { status: 'error' }
  } catch (error) {
    return isQuotaExceeded(error) ? { status: 'quota' } : { status: 'error' }
  }
}

function writeSingleV2(accountId: string, connectionId: string, record: StoredV2Record): boolean {
  return writeSingleV2Outcome(accountId, connectionId, record).status === 'ok'
}

function removeSingleSlot(accountId: string, connectionId: string): boolean {
  const store = storage()
  if (!store) return false
  const key = modelKeyStorageSlot(accountId, connectionId)
  try {
    store.removeItem(key)
    return store.getItem(key) === null
  } catch {
    return false
  }
}

/**
 * Removes `connectionId`'s v2 slot ONLY if it still holds `expectedRev` (P4R8-4).
 * Returns `'superseded'` without touching storage when another tab concurrently replaced the slot.
 */
function removeSlotIfRevisionMatches(
  accountId: string,
  connectionId: string,
  expectedRev: string,
): 'ok' | 'superseded' | 'error' {
  const current = readSingleV2Result(accountId, connectionId)
  if (!current.ok) return 'error'
  if (current.record === null) return 'ok'
  if (current.record.rev !== expectedRev) return 'superseded'
  return removeSingleSlot(accountId, connectionId) ? 'ok' : 'error'
}

/**
 * Drops a legacy `free.modelKeys.v1:<accountId>` blob ONLY when EVERY valid entry in it already has
 * its own authoritative v2 slot (key or tombstone). NEVER writes to any other connection's v2 slot,
 * making cross-tab legacy migration resurrection impossible by construction (P4R8-5).
 */
function cleanupLegacyBlobIfShadowed(accountId: string): boolean {
  const store = storage()
  if (!store) return false
  const legacyRes = readLegacyBlobResult(accountId)
  if (!legacyRes.ok) return false
  if (!legacyRes.exists) return true
  for (const id of Object.keys(legacyRes.keys)) {
    const existing = readSingleV2Result(accountId, id)
    if (!existing.ok) return false
    if (existing.record === null) return true
  }
  try {
    store.removeItem(LEGACY_PREFIX + accountId)
    return store.getItem(LEGACY_PREFIX + accountId) === null
  } catch {
    return false
  }
}

/**
 * Removes `connectionId`'s secret from a legacy `free.modelKeys.v1:<accountId>` blob AFTER `connectionId`'s
 * authoritative v2 tombstone is already written. Drops the v1 blob completely if empty or all remaining entries
 * already have v2 slots; otherwise rewrites ONLY the v1 blob without ever writing any sibling's v2 slot (P4R8-5).
 */
function removeKeyFromLegacyBlob(accountId: string, connectionId: string): boolean {
  const store = storage()
  if (!store) return false
  const legacyRes = readLegacyBlobResult(accountId)
  if (!legacyRes.ok) return false
  if (!legacyRes.exists) return true
  if (!Object.hasOwn(legacyRes.keys, connectionId)) {
    cleanupLegacyBlobIfShadowed(accountId)
    return true
  }
  const remaining: StoredModelKeys = {}
  let allRemainingShadowed = true
  for (const [id, entry] of Object.entries(legacyRes.keys)) {
    if (id === connectionId) continue
    remaining[id] = entry
    if (allRemainingShadowed) {
      const existing = readSingleV2Result(accountId, id)
      if (!existing.ok || existing.record === null) allRemainingShadowed = false
    }
  }
  try {
    if (Object.keys(remaining).length === 0 || allRemainingShadowed) {
      store.removeItem(LEGACY_PREFIX + accountId)
      return store.getItem(LEGACY_PREFIX + accountId) === null
    }
    store.setItem(LEGACY_PREFIX + accountId, JSON.stringify(remaining))
    const verified = readLegacyBlobResult(accountId)
    if (!verified.ok || Object.hasOwn(verified.keys, connectionId)) return false
    cleanupLegacyBlobIfShadowed(accountId)
    return true
  } catch {
    return false
  }
}

function readAccountRecordsResult(
  accountId: string,
): { ok: true; records: Map<string, StoredV2Record> } | { ok: false } {
  const store = storage()
  if (!store) return { ok: false }
  const prefix = `${ENTRY_PREFIX}${accountId}:`
  const records = new Map<string, StoredV2Record>()
  try {
    const len = store.length
    for (let i = 0; i < len; i += 1) {
      const key = store.key(i)
      if (!key || !key.startsWith(prefix)) continue
      const id = key.slice(prefix.length)
      if (!uuidSchema.safeParse(id).success) continue
      const raw = store.getItem(key)
      if (raw === null) continue
      const record = parseV2Record(raw)
      if (record) records.set(id, record)
    }
  } catch {
    return { ok: false }
  }
  const legacyRes = readLegacyBlobResult(accountId)
  if (!legacyRes.ok) return { ok: false }
  for (const [id, entry] of Object.entries(legacyRes.keys)) {
    if (!records.has(id)) {
      records.set(id, { kind: 'key', ...entry, rev: LEGACY_REV })
    }
  }
  return { ok: true, records }
}

function isPendingRemovalSuperseded(record: StoredV2KeyRecord, pending: PendingLocalRemoval): boolean {
  const serialized = JSON.stringify(entryOf(record))
  if (pending.observedRev !== null) {
    if (record.rev !== pending.observedRev) return true
  } else if (pending.observedRaw !== null) {
    if (serialized !== pending.observedRaw) return true
  } else if (
    pending.removalRev !== null
      ? compareModelKeyRevisions(record.rev, pending.removalRev) > 0
      : parseRevParts(record.rev).ts > pending.failedAt
  ) {
    return true
  }
  if (pending.observedRaw !== null && serialized !== pending.observedRaw) {
    return true
  }
  return false
}

function isClearSupersededForId(
  id: string,
  record: StoredV2KeyRecord,
  clearAll: PendingAccountClear,
): boolean {
  const observed = clearAll.observedById.get(id)
  const serialized = JSON.stringify(entryOf(record))
  if (observed) {
    if (observed.rev !== null && record.rev !== observed.rev) return true
    if (observed.raw !== null && serialized !== observed.raw) return true
    if (observed.rev === null && observed.raw === null && parseRevParts(record.rev).ts > clearAll.failedAt) {
      return true
    }
    return false
  }
  return parseRevParts(record.rev).ts > clearAll.failedAt
}

function filterVisibleRecords(
  accountId: string,
  records: Map<string, StoredV2Record>,
): { keys: StoredModelKeys; revisions: Record<string, string> } {
  hydratePersistedClearAll(accountId)
  const state = pendingState.get(accountId)
  if (state) {
    for (const [id, pending] of [...state.removals.entries()]) {
      const rec = records.get(id)
      const legacyRes = readLegacyBlobResult(accountId)
      const stillInLegacy = !legacyRes.ok || Object.hasOwn(legacyRes.keys, id)
      if ((!rec || rec.kind === 'tombstone') && !stillInLegacy) {
        state.removals.delete(id)
      } else if (rec && rec.kind === 'key' && isPendingRemovalSuperseded(rec, pending)) {
        state.removals.delete(id)
      }
    }
    if (state.clearAll) {
      const clearAll = state.clearAll
      let hasUnsavedRaw = false
      for (const [id, rec] of records.entries()) {
        if (rec.kind !== 'key') continue
        if (state.verifiedSinceClear.has(id)) continue
        if (isClearSupersededForId(id, rec, clearAll)) {
          state.verifiedSinceClear.add(id)
        } else {
          hasUnsavedRaw = true
        }
      }
      if (!hasUnsavedRaw) {
        state.clearAll = null
        state.verifiedSinceClear.clear()
        removePersistedClearPendingMarker(accountId)
      }
    }
    prunePendingState(accountId)
  }

  const after = pendingState.get(accountId)
  const keys: StoredModelKeys = {}
  const revisions: Record<string, string> = {}
  for (const [id, rec] of records.entries()) {
    if (rec.kind !== 'key') continue
    const entry = entryOf(rec)
    recordLastSeen(accountId, id, JSON.stringify(entry), rec.rev)
    if (after?.removals.has(id)) continue
    if (after?.clearAll && !after.verifiedSinceClear.has(id)) continue
    keys[id] = entry
    revisions[id] = rec.rev
  }
  return { keys, revisions }
}

/** Returns true when `connectionId` still has an unverified local removal/replacement suppressed in memory. */
export function isModelKeySuppressed(accountId: string, connectionId: string): boolean {
  hydratePersistedClearAll(accountId)
  const state = pendingState.get(accountId)
  if (!state) return false
  const singleRes = readEffectiveSingleResult(accountId, connectionId)
  if (singleRes.ok) {
    const rec = singleRes.record
    const pending = state.removals.get(connectionId)
    const legacyRes = readLegacyBlobResult(accountId)
    const stillInLegacy = !legacyRes.ok || Object.hasOwn(legacyRes.keys, connectionId)
    if (
      pending &&
      (((!rec || rec.kind === 'tombstone') && !stillInLegacy) ||
        (rec && rec.kind === 'key' && isPendingRemovalSuperseded(rec, pending)))
    ) {
      state.removals.delete(connectionId)
    }
    if (state.clearAll && rec && rec.kind === 'key' && !state.verifiedSinceClear.has(connectionId)) {
      if (isClearSupersededForId(connectionId, rec, state.clearAll)) {
        state.verifiedSinceClear.add(connectionId)
      }
    }
    prunePendingState(accountId)
  }
  const after = pendingState.get(accountId)
  if (!after) return false
  if (after.removals.has(connectionId)) return true
  return after.clearAll !== null && !after.verifiedSinceClear.has(connectionId)
}

/** Returns all connection IDs whose local deletion failed and remains unverified in browser storage (P4R6-4). */
export function getPendingKeyRemovals(accountId: string): string[] {
  assertDefaultProviderConfigApiAllowed()
  hydratePersistedClearAll(accountId)
  const state = pendingState.get(accountId)
  if (!state) return []
  const accountRes = readAccountRecordsResult(accountId)
  if (accountRes.ok) {
    filterVisibleRecords(accountId, accountRes.records)
  }
  const after = pendingState.get(accountId)
  if (!after) return []
  const ids = new Set<string>(after.removals.keys())
  if (after.clearAll && accountRes.ok) {
    for (const [id, rec] of accountRes.records.entries()) {
      if (rec.kind === 'key' && !after.verifiedSinceClear.has(id)) ids.add(id)
    }
  }
  return [...ids]
}

/**
 * Reconciles pending local deletions once browser storage recovers (P4R6-4 & P4R7-5).
 * Checks each connection against its captured revision before writing a tombstone to ONLY that
 * connection's slot, so a newer verified replacement from another tab is never deleted or handed
 * off as `null`.
 */
export function reconcilePendingKeyRemovals(accountId: string): {
  reconciled: string[]
  remaining: string[]
  superseded: string[]
} {
  assertDefaultProviderConfigApiAllowed()
  hydratePersistedClearAll(accountId)
  const state = pendingState.get(accountId)
  if (!state) return { reconciled: [], remaining: [], superseded: [] }
  const reconciled: string[] = []
  const remaining: string[] = []
  const superseded: string[] = []

  if (state.clearAll) {
    const accountRes = readAccountRecordsResult(accountId)
    if (!accountRes.ok) {
      return { reconciled: [], remaining: [...state.removals.keys()], superseded: [] }
    }
    const clearAll = state.clearAll
    let allCleared = true
    for (const [id, rec] of accountRes.records.entries()) {
      if (rec.kind !== 'key') continue
      if (state.verifiedSinceClear.has(id)) continue
      if (isClearSupersededForId(id, rec, clearAll)) {
        state.verifiedSinceClear.add(id)
        if (!superseded.includes(id)) superseded.push(id)
        continue
      }
      const nextRev = makeNextRev(rec.rev)
      const outcome = writeSingleV2Outcome(accountId, id, { kind: 'tombstone', rev: nextRev }, rec.rev)
      if (outcome.status === 'ok') {
        const legacyClean = removeKeyFromLegacyBlob(accountId, id)
        if (legacyClean) {
          recordLastTombstoneRev(accountId, id, nextRev)
          markTombstoneUnpropagated(accountId, id)
          clearLastSeen(accountId, id)
          bumpLocalEditGeneration(accountId, id, false)
          reconciled.push(id)
        } else {
          allCleared = false
          remaining.push(id)
        }
      } else if (outcome.status === 'superseded') {
        if (outcome.observed.kind === 'key') {
          state.verifiedSinceClear.add(id)
          if (!superseded.includes(id)) superseded.push(id)
        } else if (removeKeyFromLegacyBlob(accountId, id)) {
          recordLastTombstoneRev(accountId, id, outcome.observed.rev)
          markTombstoneUnpropagated(accountId, id)
          clearLastSeen(accountId, id)
          bumpLocalEditGeneration(accountId, id, false)
          reconciled.push(id)
        } else {
          allCleared = false
          remaining.push(id)
        }
      } else if (outcome.status === 'quota' && removeSlotIfRevisionMatches(accountId, id, rec.rev) === 'ok') {
        writeSingleV2(accountId, id, { kind: 'tombstone', rev: nextRev })
        if (removeKeyFromLegacyBlob(accountId, id)) {
          recordLastTombstoneRev(accountId, id, nextRev)
          markTombstoneUnpropagated(accountId, id)
          clearLastSeen(accountId, id)
          bumpLocalEditGeneration(accountId, id, false)
          reconciled.push(id)
        } else {
          allCleared = false
          remaining.push(id)
        }
      } else {
        allCleared = false
        remaining.push(id)
      }
    }
    if (allCleared && cleanupLegacyBlobIfShadowed(accountId)) {
      state.clearAll = null
      state.verifiedSinceClear.clear()
      removePersistedClearPendingMarker(accountId)
    }
  }

  for (const [id, pending] of [...state.removals.entries()]) {
    const res = readEffectiveSingleResult(accountId, id)
    if (!res.ok) {
      if (!remaining.includes(id)) remaining.push(id)
      continue
    }
    const rec = res.record
    if (rec === null || rec.kind === 'tombstone') {
      // H5: Verify any residual entry in the legacy v1 blob is removed before clearing pending state.
      if (!removeKeyFromLegacyBlob(accountId, id)) {
        if (!remaining.includes(id)) remaining.push(id)
        continue
      }
      state.removals.delete(id)
      if (rec?.kind === 'tombstone') {
        recordLastTombstoneRev(accountId, id, rec.rev)
        markTombstoneUnpropagated(accountId, id)
      }
      clearLastSeen(accountId, id)
      if (!reconciled.includes(id)) reconciled.push(id)
      continue
    }
    if (isPendingRemovalSuperseded(rec, pending)) {
      // Newer verified replacement saved (e.g. in another tab): discard stale pending removal without touching storage!
      state.removals.delete(id)
      if (!superseded.includes(id)) superseded.push(id)
      continue
    }
    const tombstoneRev = makeNextRev(maxRev(rec.rev, pending.removalRev))
    const outcome = writeSingleV2Outcome(
      accountId,
      id,
      { kind: 'tombstone', rev: tombstoneRev },
      res.fromLegacy ? null : rec.rev,
    )
    if (outcome.status === 'ok') {
      // H5: Always clean the legacy v1 entry regardless of whether the effective record came from v2.
      const legacyClean = removeKeyFromLegacyBlob(accountId, id)
      if (legacyClean) {
        state.removals.delete(id)
        recordLastTombstoneRev(accountId, id, tombstoneRev)
        markTombstoneUnpropagated(accountId, id)
        clearLastSeen(accountId, id)
        bumpLocalEditGeneration(accountId, id, false)
        if (!reconciled.includes(id)) reconciled.push(id)
        continue
      }
    } else if (outcome.status === 'superseded') {
      if (outcome.observed.kind === 'key') {
        state.removals.delete(id)
        recordLastSeen(accountId, id, JSON.stringify(entryOf(outcome.observed)), outcome.observed.rev)
        if (!superseded.includes(id)) superseded.push(id)
      } else if (removeKeyFromLegacyBlob(accountId, id)) {
        state.removals.delete(id)
        recordLastTombstoneRev(accountId, id, outcome.observed.rev)
        markTombstoneUnpropagated(accountId, id)
        clearLastSeen(accountId, id)
        if (!reconciled.includes(id)) reconciled.push(id)
      } else {
        if (!remaining.includes(id)) remaining.push(id)
      }
      continue
    } else if (outcome.status === 'quota' && !res.fromLegacy) {
      const removed = removeSlotIfRevisionMatches(accountId, id, rec.rev)
      if (removed === 'ok') {
        writeSingleV2(accountId, id, { kind: 'tombstone', rev: tombstoneRev })
        if (removeKeyFromLegacyBlob(accountId, id)) {
          state.removals.delete(id)
          recordLastTombstoneRev(accountId, id, tombstoneRev)
          markTombstoneUnpropagated(accountId, id)
          clearLastSeen(accountId, id)
          bumpLocalEditGeneration(accountId, id, false)
          if (!reconciled.includes(id)) reconciled.push(id)
          continue
        }
      }
      if (removed === 'superseded') {
        state.removals.delete(id)
        if (!superseded.includes(id)) superseded.push(id)
        continue
      }
    }
    if (!remaining.includes(id)) {
      remaining.push(id)
    }
  }

  prunePendingState(accountId)
  return { reconciled, remaining, superseded }
}

/** Captures the current same-tab + cross-tab revision state when queueing a `{ [connectionId]: null }` handoff (P4R7-8, P4R8-6 & P4R8-8). */
export function modelKeyRemovalToken(accountId: string, connectionId: string): ModelKeyRemovalToken {
  const localSaveGen = localSaveGenerations.get(accountId)?.get(connectionId) ?? 0
  const singleRes = readEffectiveSingleResult(accountId, connectionId)
  const rec = singleRes.ok ? singleRes.record : null
  const pending = pendingState.get(accountId)?.removals.get(connectionId)
  const fallback = lastSeenSnapshots.get(accountId)?.get(connectionId)
  const lastTombstone = lastTombstoneRevs.get(accountId)?.get(connectionId) ?? null
  const liveRaw = rec && rec.kind === 'key' ? JSON.stringify(entryOf(rec)) : null
  const liveRev = rec && rec.kind === 'key' ? rec.rev : null
  const tombstoneRev = rec && rec.kind === 'tombstone' ? rec.rev : lastTombstone
  const attempts = pending ? pending.handoffCount : 0
  if (pending) pending.handoffCount += 1
  // P4R8-6: Server handoff revision MUST use the tombstone or strictly newer pending `removalRev` (never reusing the old key's revision).
  const handoffRevision = tombstoneRev ?? pending?.removalRev ?? null
  const observedRevision = liveRev ?? pending?.observedRev ?? fallback?.rev ?? null
  return {
    localSaveGen,
    revision: handoffRevision,
    observedRevision,
    observedRaw: liveRaw ?? pending?.observedRaw ?? null,
    verifiedAbsent: singleRes.ok && (rec === null || rec.kind === 'tombstone'),
    queuedAt: pending?.failedAt ?? Date.now(),
    attempts,
  }
}

/**
 * Three-state check for a queued `{ [connectionId]: null }` handoff (P4R7-8):
 * - `'superseded'`: a newer verified save (same tab or another tab) superseded this removal -> discard it.
 * - `'unavailable'`: browser storage cannot be read right now -> defer retries instead of blindly wiping Studio's cache.
 * - `'current'`: storage confirms no newer verified replacement exists -> safe to send with `token.revision`.
 */
export function checkModelKeyRemovalStatus(
  accountId: string,
  connectionId: string,
  token: ModelKeyRemovalToken,
): ModelKeyRemovalCheck {
  const currentLocalSaveGen = localSaveGenerations.get(accountId)?.get(connectionId) ?? 0
  if (currentLocalSaveGen > token.localSaveGen) return 'superseded'

  const res = readEffectiveSingleResult(accountId, connectionId)
  if (!res.ok) return 'unavailable'

  const rec = res.record
  if (rec === null || rec.kind === 'tombstone') return 'current'

  // A live key exists in storage! Determine whether it is a newer verified replacement.
  if (token.verifiedAbsent) return 'superseded'
  if (token.observedRevision !== null) {
    if (rec.rev !== token.observedRevision) {
      return 'superseded'
    }
  } else if (token.revision !== null && compareModelKeyRevisions(rec.rev, token.revision) > 0) {
    return 'superseded'
  }
  if (token.observedRaw !== null && JSON.stringify(entryOf(rec)) !== token.observedRaw) {
    return 'superseded'
  }
  if (token.observedRevision === null && token.observedRaw === null && parseRevParts(rec.rev).ts > token.queuedAt) {
    return 'superseded'
  }
  return 'current'
}

/** Returns both visible stored keys and their cross-tab revision tags for `PUT /api/model-keys` handoff. */
export function storedModelKeysWithRevisions(accountId: string): {
  keys: StoredModelKeys
  revisions: Record<string, string>
} {
  assertDefaultProviderConfigApiAllowed()
  const res = readAccountRecordsResult(accountId)
  if (!res.ok) return { keys: {}, revisions: {} }
  return filterVisibleRecords(accountId, res.records)
}

export function storedModelKeys(accountId: string): StoredModelKeys {
  return storedModelKeysWithRevisions(accountId).keys
}

export function modelKeyFor(accountId: string, connection: Addressed): string | null {
  assertDefaultProviderConfigApiAllowed()
  const res = readEffectiveSingleResult(accountId, connection.id)
  if (!res.ok) return null
  const rec = res.record
  if (!rec || rec.kind !== 'key') return null
  const entry = entryOf(rec)
  recordLastSeen(accountId, connection.id, JSON.stringify(entry), rec.rev)
  if (isModelKeySuppressed(accountId, connection.id)) return null
  return sameModelKeyAddress(entry, connection) ? entry.key : null
}

export type SaveModelKeyResult = 'saved' | 'superseded' | 'failed'

/**
 * Detailed save outcome distinguishing a concurrent cross-tab replacement (`'superseded'`, where the
 * concurrent tab's write MUST be preserved and never handed off as `null` — P4R8-4) from a local storage
 * persistence failure (`'failed'`). Touches ONLY `connection.id`'s own v2 slot and never migrates unrelated
 * legacy v1 entries (P4R8-5).
 */
export function saveModelKeyDetailed(accountId: string, connection: Addressed, key: string): SaveModelKeyResult {
  assertDefaultProviderConfigApiAllowed()
  const entry = modelKeyEntrySchema.safeParse({ provider: connection.provider, baseUrl: connection.baseUrl, key })
  if (!entry.success) return 'failed'
  const prevRes = readEffectiveSingleResult(accountId, connection.id)
  if (!prevRes.ok) {
    recordPendingLocalRemoval(accountId, connection.id, null, null)
    return 'failed'
  }
  const prevRecord = prevRes.record
  const prevRev = prevRecord?.rev ?? lastTombstoneRevs.get(accountId)?.get(connection.id)
  const nextRev = makeNextRev(prevRev)
  const nextRecord: StoredV2KeyRecord = { kind: 'key', ...entry.data, rev: nextRev }
  const outcome = writeSingleV2Outcome(
    accountId,
    connection.id,
    nextRecord,
    prevRes.fromLegacy ? null : (prevRecord?.rev ?? null),
  )
  if (outcome.status === 'ok') {
    // H5: Remove `connection.id` from any legacy v1 blob on replacement while preserving unrelated v1 entries.
    const legacyClean = removeKeyFromLegacyBlob(accountId, connection.id)
    clearPendingRemovalForId(accountId, connection.id, true)
    clearLastTombstoneRev(accountId, connection.id)
    clearUnpropagatedTombstone(accountId, connection.id)
    recordLastSeen(accountId, connection.id, JSON.stringify(entry.data), nextRev)
    bumpLocalEditGeneration(accountId, connection.id, true)
    return legacyClean ? 'saved' : 'failed'
  }
  if (outcome.status === 'superseded') {
    // P4R8-4: Another tab concurrently committed a different valid v2 revision to this slot.
    // NEVER delete the slot, write a tombstone, or record a pending suppression over it!
    clearPendingRemovalForId(accountId, connection.id, false)
    if (outcome.observed.kind === 'key') {
      clearLastTombstoneRev(accountId, connection.id)
      clearUnpropagatedTombstone(accountId, connection.id)
      recordLastSeen(accountId, connection.id, JSON.stringify(entryOf(outcome.observed)), outcome.observed.rev)
    } else {
      recordLastTombstoneRev(accountId, connection.id, outcome.observed.rev)
      clearLastSeen(accountId, connection.id)
    }
    return 'superseded'
  }
  // Replacement write failed: clean up ONLY `connection.id`'s own slot if it STILL holds our observed
  // stale revision (never touching another tab's concurrent replacement or sibling connections!).
  if (prevRecord && prevRecord.kind === 'key') {
    if (!prevRes.fromLegacy) {
      const removed = removeSlotIfRevisionMatches(accountId, connection.id, prevRecord.rev)
      if (removed === 'superseded') {
        clearPendingRemovalForId(accountId, connection.id, false)
        return 'superseded'
      }
      if (removed === 'ok') {
        const tombstoneRev = makeNextRev(prevRecord.rev)
        // Best-effort tombstone after freeing quota so the per-connection revision remains monotonic across tabs.
        writeSingleV2(accountId, connection.id, { kind: 'tombstone', rev: tombstoneRev })
        recordLastTombstoneRev(accountId, connection.id, tombstoneRev)
        clearPendingRemovalForId(accountId, connection.id, false)
        clearLastSeen(accountId, connection.id)
        bumpLocalEditGeneration(accountId, connection.id, false)
        return 'failed'
      }
    }
    const removalRev = makeNextRev(prevRecord.rev)
    recordPendingLocalRemoval(accountId, connection.id, JSON.stringify(entryOf(prevRecord)), prevRecord.rev, removalRev)
    return 'failed'
  }
  return 'failed'
}

/**
 * Saves nothing for a key Studio would refuse (`modelKeySchema`); returns `true` only when the
 * per-connection write persisted and verified on read-back. Touches ONLY `connection.id`'s own
 * storage slot (including on failed-write cleanup), making cross-tab overwrites of sibling
 * connections or concurrent same-connection replacements impossible (P4R7-6, P4R8-4 & P4R8-5).
 */
export function saveModelKey(accountId: string, connection: Addressed, key: string): boolean {
  return saveModelKeyDetailed(accountId, connection, key) === 'saved'
}

/** Cross-tab locked save (H4): serializes read-generate-write-verify via Web Locks when available. */
export function saveModelKeyDetailedLocked(
  accountId: string,
  connection: Addressed,
  key: string,
): Promise<SaveModelKeyResult> {
  return withModelKeyLock(accountId, connection.id, () => saveModelKeyDetailed(accountId, connection, key))
}

/**
 * Advances `connectionId`'s local v2 revision strictly above `authoritativeServerRev` when a behind-clock
 * browser's explicit local Apply update was rejected by Studio as stale (M4). Guarded by CAS against
 * `expectedLocalRev` so another tab's concurrent write is never overwritten.
 */
export function rebaseModelKeyRevisionAbove(
  accountId: string,
  connectionId: string,
  expectedLocalRev: string | undefined,
  authoritativeServerRev: string,
): string | null {
  assertDefaultProviderConfigApiAllowed()
  const current = readSingleV2Result(accountId, connectionId)
  if (!current.ok || !current.record) return null
  if (expectedLocalRev !== undefined && current.record.rev !== expectedLocalRev) return null
  if (compareModelKeyRevisions(current.record.rev, authoritativeServerRev) > 0) {
    return current.record.rev
  }
  const rebasedRev = makeNextRev(authoritativeServerRev)
  const outcome = writeSingleV2Outcome(
    accountId,
    connectionId,
    { ...current.record, rev: rebasedRev },
    current.record.rev,
  )
  if (outcome.status !== 'ok') return null
  if (current.record.kind === 'key') {
    recordLastSeen(accountId, connectionId, JSON.stringify(entryOf(current.record)), rebasedRev)
  } else {
    recordLastTombstoneRev(accountId, connectionId, rebasedRev)
  }
  return rebasedRev
}

/**
 * Removes ONLY `connectionId`'s credential by atomically writing a secret-free tombstone with a
 * strictly newer cross-tab revision into `connectionId`'s own slot (P4R7-6, P4R8-4, P4R8-5 & P4R8-6).
 */
export function removeModelKey(accountId: string, connectionId: string): boolean {
  assertDefaultProviderConfigApiAllowed()
  const prevRes = readEffectiveSingleResult(accountId, connectionId)
  if (!prevRes.ok) {
    recordPendingLocalRemoval(accountId, connectionId, null, null)
    bumpLocalEditGeneration(accountId, connectionId, false)
    return false
  }
  const prevRecord = prevRes.record
  if (prevRecord === null || prevRecord.kind === 'tombstone') {
    // H5: Always clean any residual legacy v1 entry even when the effective record was absent or a v2 tombstone.
    if (!removeKeyFromLegacyBlob(accountId, connectionId)) {
      recordPendingLocalRemoval(accountId, connectionId, null, prevRecord?.rev ?? null)
      bumpLocalEditGeneration(accountId, connectionId, false)
      return false
    }
    clearPendingRemovalForId(accountId, connectionId, false)
    if (prevRecord?.kind === 'tombstone') {
      recordLastTombstoneRev(accountId, connectionId, prevRecord.rev)
    }
    clearLastSeen(accountId, connectionId)
    bumpLocalEditGeneration(accountId, connectionId, false)
    return true
  }
  const tombstoneRev = makeNextRev(prevRecord.rev)
  const outcome = writeSingleV2Outcome(
    accountId,
    connectionId,
    { kind: 'tombstone', rev: tombstoneRev },
    prevRes.fromLegacy ? null : prevRecord.rev,
  )
  if (outcome.status === 'ok') {
    // H5: Always clean any legacy v1 entry regardless of whether the effective record came from v1 or v2.
    const legacyClean = removeKeyFromLegacyBlob(accountId, connectionId)
    if (legacyClean) {
      clearPendingRemovalForId(accountId, connectionId, false)
      recordLastTombstoneRev(accountId, connectionId, tombstoneRev)
      clearUnpropagatedTombstone(accountId, connectionId)
      clearLastSeen(accountId, connectionId)
      bumpLocalEditGeneration(accountId, connectionId, false)
      return true
    }
  } else if (outcome.status === 'superseded') {
    if (outcome.observed.kind === 'tombstone') {
      if (!removeKeyFromLegacyBlob(accountId, connectionId)) {
        recordPendingLocalRemoval(accountId, connectionId, null, outcome.observed.rev, makeNextRev(outcome.observed.rev))
        bumpLocalEditGeneration(accountId, connectionId, false)
        return false
      }
      clearPendingRemovalForId(accountId, connectionId, false)
      recordLastTombstoneRev(accountId, connectionId, outcome.observed.rev)
      clearUnpropagatedTombstone(accountId, connectionId)
      clearLastSeen(accountId, connectionId)
    } else {
      clearPendingRemovalForId(accountId, connectionId, false)
      clearLastTombstoneRev(accountId, connectionId)
      clearUnpropagatedTombstone(accountId, connectionId)
      recordLastSeen(accountId, connectionId, JSON.stringify(entryOf(outcome.observed)), outcome.observed.rev)
    }
    bumpLocalEditGeneration(accountId, connectionId, false)
    return true
  } else if (outcome.status === 'quota' && !prevRes.fromLegacy) {
    const removed = removeSlotIfRevisionMatches(accountId, connectionId, prevRecord.rev)
    if (removed === 'ok') {
      // Under QuotaExceededError, removing the slot first deletes the secret and frees space for the tombstone.
      writeSingleV2(accountId, connectionId, { kind: 'tombstone', rev: tombstoneRev })
      if (removeKeyFromLegacyBlob(accountId, connectionId)) {
        clearPendingRemovalForId(accountId, connectionId, false)
        recordLastTombstoneRev(accountId, connectionId, tombstoneRev)
        clearUnpropagatedTombstone(accountId, connectionId)
        clearLastSeen(accountId, connectionId)
        bumpLocalEditGeneration(accountId, connectionId, false)
        return true
      }
    }
    if (removed === 'superseded') {
      clearPendingRemovalForId(accountId, connectionId, false)
      return true
    }
  }
  recordPendingLocalRemoval(
    accountId,
    connectionId,
    JSON.stringify(entryOf(prevRecord)),
    prevRecord.rev,
    tombstoneRev,
  )
  bumpLocalEditGeneration(accountId, connectionId, false)
  return false
}

/** Cross-tab locked removal (H4): serializes read-generate-tombstone-verify via Web Locks when available. */
export function removeModelKeyLocked(accountId: string, connectionId: string): Promise<boolean> {
  return withModelKeyLock(accountId, connectionId, () => removeModelKey(accountId, connectionId))
}

/** Drops the keys of connections that are gone, re-addressed or keyless, and returns their IDs. */
export function retainModelKeys(
  accountId: string,
  connections: readonly (Addressed & { hasKey: boolean })[],
): string[] {
  assertDefaultProviderConfigApiAllowed()
  const accountRes = readAccountRecordsResult(accountId)
  if (!accountRes.ok) return []
  const current = new Map(connections.filter(({ hasKey }) => hasKey).map((connection) => [connection.id, connection]))
  const { keys: visible } = filterVisibleRecords(accountId, accountRes.records)
  const dropped = Object.entries(visible)
    .filter(([id, entry]) => {
      const connection = current.get(id)
      return !connection || !sameModelKeyAddress(entry, connection)
    })
    .map(([id]) => id)
  if (dropped.length === 0) return []
  for (const id of dropped) {
    removeModelKey(accountId, id)
  }
  return dropped
}

export function clearModelKeys(accountId: string): boolean {
  assertDefaultProviderConfigApiAllowed()
  const store = storage()
  const accountRes = readAccountRecordsResult(accountId)
  if (!store || !accountRes.ok) {
    const state = getOrCreatePendingState(accountId)
    const observedById = new Map<string, { raw: string | null; rev: string | null }>()
    const cached = lastSeenSnapshots.get(accountId)
    if (cached) {
      for (const [id, snap] of cached.entries()) {
        observedById.set(id, { raw: snap.raw, rev: snap.rev })
      }
    }
    state.clearAll = { failedAt: Date.now(), observedById }
    state.verifiedSinceClear.clear()
    persistClearPendingMarker(accountId, state.clearAll)
    return false
  }

  const prefix = `${ENTRY_PREFIX}${accountId}:`
  const keysToRemove: string[] = []
  let allRemoved = true
  try {
    const len = store.length
    for (let i = 0; i < len; i += 1) {
      const key = store.key(i)
      if (key && key.startsWith(prefix)) keysToRemove.push(key)
    }
    keysToRemove.push(LEGACY_PREFIX + accountId)
    for (const key of keysToRemove) {
      store.removeItem(key)
      if (store.getItem(key) !== null) allRemoved = false
    }
  } catch {
    allRemoved = false
  }

  if (allRemoved) {
    pendingState.delete(accountId)
    removePersistedClearPendingMarker(accountId)
    clearLastSeen(accountId)
    clearLastTombstoneRev(accountId)
    clearUnpropagatedTombstone(accountId)
    const knownIds = new Set<string>([
      ...accountRes.records.keys(),
      ...(localEditGenerations.get(accountId)?.keys() ?? []),
    ])
    for (const id of knownIds) bumpLocalEditGeneration(accountId, id, false)
    return true
  }

  const state = getOrCreatePendingState(accountId)
  const observedById = new Map<string, { raw: string | null; rev: string | null }>()
  for (const [id, rec] of accountRes.records.entries()) {
    if (rec.kind === 'key') {
      observedById.set(id, { raw: JSON.stringify(entryOf(rec)), rev: rec.rev })
      bumpLocalEditGeneration(accountId, id, false)
    }
  }
  state.clearAll = { failedAt: Date.now(), observedById }
  state.verifiedSinceClear.clear()
  persistClearPendingMarker(accountId, state.clearAll)
  return false
}
