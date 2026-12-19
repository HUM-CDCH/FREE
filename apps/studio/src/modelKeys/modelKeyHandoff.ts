import { authenticatedFetch } from '../auth/authenticatedFetch'
import * as modelKeyStore from './modelKeyStore'
import type { ModelKeyRemovalCheck, ModelKeyRemovalToken } from './modelKeyStore'

export type ModelKeyHandoffReport = {
  ok: boolean
  accepted: string[]
  rejected: Record<string, string>
  unaccepted: string[]
}

export type SendModelKeysOptions = {
  /** Connection IDs just written/removed by this browser that may safely rebase above a newer server revision on clock skew (M4). */
  rebaseIds?: readonly string[]
}

// Maps accountId -> (connectionId -> captured removal token when queued).
const pendingRemovals = new Map<string, Map<string, ModelKeyRemovalToken>>()
const pendingRebaseIds = new Map<string, Set<string>>()
const lastReports = new Map<string, ModelKeyHandoffReport>()
let activeAccount: string | null = null
let running: Promise<void> | null = null
let queued: Promise<void> | null = null

export function lastModelKeyHandoffReport(accountId: string): ModelKeyHandoffReport | null {
  return lastReports.get(accountId) ?? null
}

function captureRemovalToken(accountId: string, connectionId: string): ModelKeyRemovalToken {
  if (Object.hasOwn(modelKeyStore, 'modelKeyRemovalToken') && typeof modelKeyStore.modelKeyRemovalToken === 'function') {
    return modelKeyStore.modelKeyRemovalToken(accountId, connectionId)
  }
  return {
    localSaveGen: 0,
    revision: null,
    observedRevision: null,
    observedRaw: null,
    verifiedAbsent: false,
    queuedAt: Date.now(),
    attempts: 0,
  }
}

function checkRemovalStatus(
  accountId: string,
  connectionId: string,
  token: ModelKeyRemovalToken,
): ModelKeyRemovalCheck {
  if (
    Object.hasOwn(modelKeyStore, 'checkModelKeyRemovalStatus') &&
    typeof modelKeyStore.checkModelKeyRemovalStatus === 'function'
  ) {
    return modelKeyStore.checkModelKeyRemovalStatus(accountId, connectionId, token)
  }
  return 'current'
}

function readKeysWithRevisions(accountId: string): {
  keys: ReturnType<typeof modelKeyStore.storedModelKeys>
  revisions: Record<string, string>
} {
  if (
    Object.hasOwn(modelKeyStore, 'storedModelKeysWithRevisions') &&
    typeof modelKeyStore.storedModelKeysWithRevisions === 'function'
  ) {
    return modelKeyStore.storedModelKeysWithRevisions(accountId)
  }
  return { keys: modelKeyStore.storedModelKeys(accountId), revisions: {} }
}

function reconcileAndCollectTombstones(accountId: string): string[] {
  const ids = new Set<string>()
  if (
    Object.hasOwn(modelKeyStore, 'reconcilePendingKeyRemovals') &&
    typeof modelKeyStore.reconcilePendingKeyRemovals === 'function'
  ) {
    const result = modelKeyStore.reconcilePendingKeyRemovals(accountId)
    for (const id of result.reconciled) ids.add(id)
  }
  if (
    Object.hasOwn(modelKeyStore, 'drainReconciledTombstoneIds') &&
    typeof modelKeyStore.drainReconciledTombstoneIds === 'function'
  ) {
    for (const id of modelKeyStore.drainReconciledTombstoneIds(accountId)) ids.add(id)
  }
  return [...ids]
}

function queueRemovals(
  accountId: string,
  removed: Iterable<readonly [string, ModelKeyRemovalToken]>,
  overwriteExisting: boolean,
): void {
  let removals = pendingRemovals.get(accountId)
  for (const [id, token] of removed) {
    // Requeue/retain a removal unless a newer verified save (same tab or cross-tab) has superseded it (P4R5-14 & P4R6-10).
    if (checkRemovalStatus(accountId, id, token) === 'superseded') continue
    if (!removals) {
      removals = new Map<string, ModelKeyRemovalToken>()
      pendingRemovals.set(accountId, removals)
    }
    const existing = removals.get(id)
    if (!existing) {
      removals.set(id, token)
    } else if (overwriteExisting) {
      // P4R8-8: If re-queueing the exact same unresolved removal (e.g. an Apply retry while storage is unreadable),
      // preserve prior `attempts` & `queuedAt` so retry deferral is never bypassed!
      const sameRemoval =
        existing.revision === token.revision &&
        existing.observedRevision === token.observedRevision &&
        existing.observedRaw === token.observedRaw
      removals.set(
        id,
        sameRemoval
          ? {
              ...token,
              attempts: Math.max(existing.attempts, token.attempts),
              queuedAt: Math.min(existing.queuedAt, token.queuedAt),
            }
          : token,
      )
    }
  }
}

/**
 * Hands this browser's keys for `accountId` to Studio (`PUT /api/model-keys`), with `null` for each removed key
 * and per-connection `revisions` fencing stale cross-tab removals on the server (P4R7-8).
 * Best effort: resolves even when Studio is unreachable or refuses, and keeps unsuperseded removals for the next call.
 * A call made while one runs sends once more after it (concurrent callers share that follow-up), so the newest state
 * always arrives.
 */
export function sendModelKeys(
  accountId: string,
  removed: readonly string[] = [],
  options?: SendModelKeysOptions,
): Promise<void> {
  if (removed.length > 0) {
    queueRemovals(
      accountId,
      removed.map((id) => [id, captureRemovalToken(accountId, id)] as const),
      true,
    )
  }
  if (options?.rebaseIds && options.rebaseIds.length > 0) {
    let set = pendingRebaseIds.get(accountId)
    if (!set) {
      set = new Set()
      pendingRebaseIds.set(accountId, set)
    }
    for (const id of options.rebaseIds) set.add(id)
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

/** Sends keys and returns the parsed server acceptance/rejection report for the completed handoff (M4). */
export async function sendModelKeysDetailed(
  accountId: string,
  removed: readonly string[] = [],
  options?: SendModelKeysOptions,
): Promise<ModelKeyHandoffReport> {
  await sendModelKeys(accountId, removed, options)
  return lastReports.get(accountId) ?? { ok: true, accepted: [], rejected: {}, unaccepted: [] }
}

function parseHandoffResponse(body: unknown): {
  hasAccepted: boolean
  accepted: string[]
  rejected: Record<string, string>
} {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { hasAccepted: false, accepted: [], rejected: {} }
  }
  const obj = body as Record<string, unknown>
  const hasAccepted = Array.isArray(obj.accepted)
  const accepted = Array.isArray(obj.accepted)
    ? obj.accepted.filter((id): id is string => typeof id === 'string')
    : []
  const rejected: Record<string, string> = {}
  if (obj.rejected && typeof obj.rejected === 'object' && !Array.isArray(obj.rejected)) {
    for (const [id, rev] of Object.entries(obj.rejected as Record<string, unknown>)) {
      if (typeof rev === 'string' && rev.length > 0) rejected[id] = rev
    }
  }
  return { hasAccepted, accepted, rejected }
}

function rebaseRevisionAbove(
  accountId: string,
  connectionId: string,
  expectedLocalRev: string | undefined,
  serverRev: string,
): string | null {
  if (
    Object.hasOwn(modelKeyStore, 'rebaseModelKeyRevisionAbove') &&
    typeof modelKeyStore.rebaseModelKeyRevisionAbove === 'function'
  ) {
    return modelKeyStore.rebaseModelKeyRevisionAbove(accountId, connectionId, expectedLocalRev, serverRev)
  }
  return null
}

async function put(accountId: string): Promise<void> {
  const rebaseSet = pendingRebaseIds.get(accountId) ?? new Set<string>()
  pendingRebaseIds.delete(accountId)
  // P4R6-4 & P4R8-6: Reconcile any earlier failed local removals now that storage may have recovered,
  // and propagate every newly reconciled tombstone revision to Studio via `PUT /api/model-keys`.
  const reconciledTombstoneIds = reconcileAndCollectTombstones(accountId)
  const rawMap = new Map<string, ModelKeyRemovalToken>(pendingRemovals.get(accountId)?.entries() ?? [])
  pendingRemovals.delete(accountId)
  for (const id of reconciledTombstoneIds) {
    const tombstoneToken = captureRemovalToken(accountId, id)
    if (checkRemovalStatus(accountId, id, tombstoneToken) !== 'superseded') {
      rawMap.set(id, tombstoneToken)
    }
  }
  const rawRemovals = [...rawMap.entries()]

  // P4R7-8: Three-state verification ('current' | 'superseded' | 'unavailable'):
  // - 'superseded' -> drop permanently (never erase a newer replacement).
  // - 'unavailable' + attempts > 0 -> defer retry until storage can verify the removal is still current!
  // - 'current' (or fresh user removal attempts === 0) -> send with captured revision.
  const activeRemovals: Array<readonly [string, ModelKeyRemovalToken]> = []
  const deferredRemovals: Array<readonly [string, ModelKeyRemovalToken]> = []
  for (const [id, token] of rawRemovals) {
    const verdict = checkRemovalStatus(accountId, id, token)
    if (verdict === 'superseded') continue
    if (verdict === 'unavailable' && token.attempts > 0) {
      deferredRemovals.push([id, token])
      continue
    }
    activeRemovals.push([id, token])
  }
  if (deferredRemovals.length > 0) {
    queueRemovals(accountId, deferredRemovals, false)
  }

  const removedSet = new Set(activeRemovals.map(([id]) => id))
  const keys: Record<string, ReturnType<typeof modelKeyStore.storedModelKeys>[string] | null> = Object.fromEntries(
    activeRemovals.map(([id]) => [id, null]),
  )
  const revisions: Record<string, string> = {}
  for (const [id, token] of activeRemovals) {
    if (token.revision !== null) revisions[id] = token.revision
  }
  const { keys: storedKeys, revisions: storedRevs } = readKeysWithRevisions(accountId)
  for (const [id, entry] of Object.entries(storedKeys)) {
    if (removedSet.has(id)) continue
    keys[id] = entry
    if (storedRevs[id]) revisions[id] = storedRevs[id]!
  }
  if (Object.keys(keys).length === 0) {
    lastReports.set(accountId, { ok: true, accepted: [], rejected: {}, unaccepted: [] })
    return
  }

  const dispatchOnce = async (allowRebase: boolean): Promise<void> => {
    const response = await authenticatedFetch('/api/model-keys', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        account: accountId,
        keys,
        ...(Object.keys(revisions).length > 0 ? { revisions } : {}),
      }),
    })
    if (!response.ok) {
      queueRemovals(
        accountId,
        activeRemovals.map(([id, token]) => [id, { ...token, attempts: token.attempts + 1 }] as const),
        false,
      )
      lastReports.set(accountId, { ok: false, accepted: [], rejected: {}, unaccepted: Object.keys(keys) })
      return
    }
    const rawBody = await response.json().catch(() => null)
    const { hasAccepted, accepted, rejected } = parseHandoffResponse(rawBody)
    if (allowRebase && rebaseSet.size > 0 && Object.keys(rejected).length > 0) {
      let didRebase = false
      for (const [id, serverRev] of Object.entries(rejected)) {
        if (!rebaseSet.has(id)) continue
        const rebased = rebaseRevisionAbove(accountId, id, revisions[id], serverRev)
        if (rebased) {
          revisions[id] = rebased
          didRebase = true
        }
      }
      if (didRebase) {
        await dispatchOnce(false)
        return
      }
    }
    const acceptedSet = new Set(accepted)
    const rejectedRemovalIds = new Set(Object.keys(rejected).filter((id) => removedSet.has(id)))
    if (rejectedRemovalIds.size > 0) {
      queueRemovals(
        accountId,
        activeRemovals
          .filter(([id]) => rejectedRemovalIds.has(id))
          .map(([id, token]) => [id, { ...token, attempts: token.attempts + 1 }] as const),
        false,
      )
    }
    const unaccepted = new Set<string>(Object.keys(rejected))
    if (hasAccepted) {
      for (const [id, entry] of Object.entries(keys)) {
        if (entry !== null && !acceptedSet.has(id)) unaccepted.add(id)
      }
    }
    const unacceptedList = [...unaccepted]
    lastReports.set(accountId, {
      ok: hasAccepted && unacceptedList.length === 0 && Object.keys(rejected).length === 0,
      accepted,
      rejected,
      unaccepted: unacceptedList,
    })
  }

  try {
    await dispatchOnce(true)
  } catch {
    queueRemovals(
      accountId,
      activeRemovals.map(([id, token]) => [id, { ...token, attempts: token.attempts + 1 }] as const),
      false,
    )
    lastReports.set(accountId, { ok: false, accepted: [], rejected: {}, unaccepted: Object.keys(keys) })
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
