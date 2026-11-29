import { authenticatedFetch } from '../auth/authenticatedFetch'
import { storedModelKeys } from './modelKeyStore'

const pendingRemovals = new Map<string, Set<string>>()
let activeAccount: string | null = null
type Handoff = { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void }

function createHandoff(): Handoff {
  // Studio's browser targets include versions without Promise.withResolvers.
  let resolve!: Handoff['resolve']
  let reject!: Handoff['reject']
  const promise = new Promise<void>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}
type HandoffState = { phase: 'idle' } | { phase: 'sending'; queued: Map<string, Handoff> }
let handoff: HandoffState = { phase: 'idle' }

function queueRemovals(accountId: string, removed: Iterable<string>): void {
  const removals = pendingRemovals.get(accountId) ?? new Set<string>()
  for (const id of removed) removals.add(id)
  if (removals.size > 0) pendingRemovals.set(accountId, removals)
}

/**
 * Hands this browser's keys for `accountId` to Studio (`PUT /api/model-keys`), with `null` for each removed key.
 * Best effort: resolves even when Studio is unreachable or refuses, and keeps the removals for the next call. A call
 * made while one runs sends once more after it (concurrent callers share that follow-up), so the newest state always
 * arrives.
 */
export function sendModelKeys(accountId: string, removed: readonly string[] = []): Promise<void> {
  queueRemovals(accountId, removed)
  if (handoff.phase === 'sending') {
    const queued = handoff.queued.get(accountId)
    if (queued) return queued.promise
    const next = createHandoff()
    handoff.queued.set(accountId, next)
    return next.promise
  }

  const next = createHandoff()
  const queue = new Map<string, Handoff>()
  handoff = { phase: 'sending', queued: queue }
  void drain(accountId, next, queue)
  return next.promise
}

async function drain(accountId: string, current: Handoff, queue: Map<string, Handoff>) {
  while (true) {
    try {
      await put(accountId)
      current.resolve()
    } catch (error) {
      current.reject(error)
    }
    const next = queue.entries().next()
    if (next.done) {
      handoff = { phase: 'idle' }
      return
    }
    const [nextAccount, nextHandoff] = next.value
    accountId = nextAccount
    current = nextHandoff
    queue.delete(nextAccount)
  }
}

async function put(accountId: string): Promise<void> {
  const removals = [...(pendingRemovals.get(accountId) ?? [])]
  pendingRemovals.delete(accountId)
  const keys: Record<string, ReturnType<typeof storedModelKeys>[string] | null> = Object.fromEntries(
    removals.map((id) => [id, null]),
  )
  for (const [id, entry] of Object.entries(storedModelKeys(accountId))) keys[id] = entry
  if (Object.keys(keys).length === 0) return
  try {
    const response = await authenticatedFetch('/api/model-keys', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: accountId, keys }),
    })
    if (!response.ok) queueRemovals(accountId, removals)
  } catch {
    queueRemovals(accountId, removals)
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
