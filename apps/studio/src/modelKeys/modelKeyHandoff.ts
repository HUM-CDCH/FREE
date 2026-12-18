import { authenticatedFetch } from '../auth/authenticatedFetch'
import * as modelKeyStore from './modelKeyStore'
import type { ModelKeyRemovalToken } from './modelKeyStore'

// Maps accountId -> (connectionId -> captured removal token when queued).
const pendingRemovals = new Map<string, Map<string, ModelKeyRemovalToken>>()
let activeAccount: string | null = null
let running: Promise<void> | null = null
let queued: Promise<void> | null = null

function captureRemovalToken(accountId: string, connectionId: string): ModelKeyRemovalToken {
  if (Object.hasOwn(modelKeyStore, 'modelKeyRemovalToken') && typeof modelKeyStore.modelKeyRemovalToken === 'function') {
    return modelKeyStore.modelKeyRemovalToken(accountId, connectionId)
  }
  return {
    localSaveGen: 0,
    sharedToken: null,
    sharedOp: null,
    observedRaw: null,
    verifiedAbsent: false,
    queuedAt: Date.now(),
  }
}

function isRemovalSuperseded(accountId: string, connectionId: string, token: ModelKeyRemovalToken): boolean {
  if (
    Object.hasOwn(modelKeyStore, 'isModelKeyRemovalSuperseded') &&
    typeof modelKeyStore.isModelKeyRemovalSuperseded === 'function'
  ) {
    return modelKeyStore.isModelKeyRemovalSuperseded(accountId, connectionId, token)
  }
  return false
}

function reconcileStorage(accountId: string): void {
  if (
    Object.hasOwn(modelKeyStore, 'reconcilePendingKeyRemovals') &&
    typeof modelKeyStore.reconcilePendingKeyRemovals === 'function'
  ) {
    modelKeyStore.reconcilePendingKeyRemovals(accountId)
  }
}

function queueRemovals(
  accountId: string,
  removed: Iterable<readonly [string, ModelKeyRemovalToken]>,
  overwriteExisting: boolean,
): void {
  let removals = pendingRemovals.get(accountId)
  for (const [id, token] of removed) {
    // Requeue/retain a removal only if no newer verified save (same tab or cross-tab) has superseded it (P4R5-14 & P4R6-10).
    if (isRemovalSuperseded(accountId, id, token)) continue
    if (!removals) {
      removals = new Map<string, ModelKeyRemovalToken>()
      pendingRemovals.set(accountId, removals)
    }
    if (overwriteExisting || !removals.has(id)) {
      removals.set(id, token)
    }
  }
}

/**
 * Hands this browser's keys for `accountId` to Studio (`PUT /api/model-keys`), with `null` for each removed key.
 * Best effort: resolves even when Studio is unreachable or refuses, and keeps unsuperseded removals for the next call.
 * A call made while one runs sends once more after it (concurrent callers share that follow-up), so the newest state
 * always arrives.
 */
export function sendModelKeys(accountId: string, removed: readonly string[] = []): Promise<void> {
  if (removed.length > 0) {
    queueRemovals(
      accountId,
      removed.map((id) => [id, captureRemovalToken(accountId, id)] as const),
      true,
    )
  }
  if (!running) {
    running = put(accountId).finally(() => {
      running = null
    })
    return running
  }
  queued ??= running.then(() => {
    queued = null
    return sendModelKeys(accountId)
  })
  return queued
}

async function put(accountId: string): Promise<void> {
  // P4R6-4: If browser storage recovered after a prior failed local removal, physically delete stale entries now.
  reconcileStorage(accountId)
  const rawRemovals = [...(pendingRemovals.get(accountId)?.entries() ?? [])]
  pendingRemovals.delete(accountId)
  // Drop any queued removal already superseded by a newer verified replacement in this tab or another tab (P4R6-10).
  const activeRemovals = rawRemovals.filter(([id, token]) => !isRemovalSuperseded(accountId, id, token))
  const removedSet = new Set(activeRemovals.map(([id]) => id))
  const keys: Record<string, ReturnType<typeof modelKeyStore.storedModelKeys>[string] | null> = Object.fromEntries(
    activeRemovals.map(([id]) => [id, null]),
  )
  for (const [id, entry] of Object.entries(modelKeyStore.storedModelKeys(accountId))) {
    if (removedSet.has(id)) continue
    keys[id] = entry
  }
  if (Object.keys(keys).length === 0) return
  try {
    const response = await authenticatedFetch('/api/model-keys', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: accountId, keys }),
    })
    if (!response.ok) queueRemovals(accountId, activeRemovals, false)
  } catch {
    queueRemovals(accountId, activeRemovals, false)
  }
}

/** Names the signed-in account whose keys `ensureModelKeysSent` hands over; `null` once the account's page unmounts. */
export function setModelKeyAccount(accountId: string | null): void {
  activeAccount = accountId
}

/** Awaited before a POST that starts model work: resolves once this browser's keys reached Studio (best effort). */
export function ensureModelKeysSent(): Promise<void> {
  return activeAccount ? sendModelKeys(activeAccount) : Promise.resolve()
}
