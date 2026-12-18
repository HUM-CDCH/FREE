import { authenticatedFetch } from '../auth/authenticatedFetch'
import * as modelKeyStore from './modelKeyStore'

// Maps accountId -> (connectionId -> editGeneration at which removal was queued).
const pendingRemovals = new Map<string, Map<string, number>>()
let activeAccount: string | null = null
let running: Promise<void> | null = null
let queued: Promise<void> | null = null

function editGenerationOf(accountId: string, connectionId: string): number {
  return typeof modelKeyStore.modelKeyEditGeneration === 'function'
    ? modelKeyStore.modelKeyEditGeneration(accountId, connectionId)
    : 0
}

function queueRemovals(
  accountId: string,
  removed: Iterable<readonly [string, number]>,
): void {
  let removals = pendingRemovals.get(accountId)
  for (const [id, generation] of removed) {
    // Requeue/retain a removal only if no newer verified edit has superseded it (P4R5-14).
    if (editGenerationOf(accountId, id) > generation) continue
    if (!removals) {
      removals = new Map<string, number>()
      pendingRemovals.set(accountId, removals)
    }
    const existing = removals.get(id)
    if (existing === undefined || generation > existing) {
      removals.set(id, generation)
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
      removed.map((id) => [id, editGenerationOf(accountId, id)] as const),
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
  const rawRemovals = [...(pendingRemovals.get(accountId)?.entries() ?? [])]
  pendingRemovals.delete(accountId)
  // Drop any queued removal already superseded by a newer verified edit (e.g. a replacement save).
  const activeRemovals = rawRemovals.filter(([id, generation]) => editGenerationOf(accountId, id) <= generation)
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
    if (!response.ok) queueRemovals(accountId, activeRemovals)
  } catch {
    queueRemovals(accountId, activeRemovals)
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
