import { useCallback, useEffect, useRef, useState } from 'react'
import { authenticatedFetch } from './auth/authenticatedFetch'
import type { ChatHistory } from '../shared/schemaChat.contract'
import {
  PROJECT_CHAT_APPEND_LIMIT,
  projectChatResponseSchema,
  type ProjectChatEntry,
  type ProjectChatEntryRecord,
} from '../shared/projectChat.contract'

/** The conversation a request's model reads: at most this many characters of the latest messages… */
export const HISTORY_CHARACTER_BUDGET = 24_000
/** …and at most this many messages, well under the server's cap. */
export const HISTORY_MESSAGE_LIMIT = 200
const OMITTED: ChatHistory[number] = { role: 'note', text: 'Earlier messages are left out.' }
const STEP_NOTE_PREFIX = 'The researcher chose '
const DOCUMENT_NOTE_PREFIX = 'The researcher turned to the Source Document '

function isExplicitDocumentNote(entry: ChatHistory[number] | undefined): boolean {
  return Boolean(entry && entry.role === 'note' && entry.text.startsWith(DOCUMENT_NOTE_PREFIX))
}

function isDocumentAttributionNote(entry: ChatHistory[number] | undefined): boolean {
  return Boolean(
    entry &&
    entry.role === 'note' &&
    entry.text !== OMITTED.text &&
    !entry.text.startsWith(STEP_NOTE_PREFIX),
  )
}

/**
 * The latest messages that fit the budget, oldest first. What is left out is said, and the Source Document the first
 * kept message was about stays named: the last document-turn note before the cut goes first, even when a workflow step
 * note sits between the document turn and the cut or starts the kept slice (ADR 0028).
 */
export function boundedHistory(history: ChatHistory, characters = HISTORY_CHARACTER_BUDGET, messages = HISTORY_MESSAGE_LIMIT): ChatHistory {
  let used = 0
  let start = history.length
  while (start > 0 && history.length - start < messages) {
    const size = history[start - 1]!.text.length
    if (used + size > characters) break
    used += size
    start -= 1
  }
  if (start === 0) return history
  const kept = history.slice(start)
  const before = history.slice(0, start)
  const hasExplicitDocumentNote =
    isExplicitDocumentNote(kept[0]) || before.some(isExplicitDocumentNote)
  const document = hasExplicitDocumentNote
    ? (isExplicitDocumentNote(kept[0]) ? undefined : before.findLast(isExplicitDocumentNote))
    : (isDocumentAttributionNote(kept[0]) ? undefined : before.findLast(isDocumentAttributionNote))
  return [OMITTED, ...(document ? [document] : []), ...kept]
}

const url = (projectContextId: string, entryId?: string) =>
  `/api/project-contexts/${projectContextId}/chat${entryId ? `/${entryId}` : ''}`

async function readProjectChat(projectContextId: string, signal: AbortSignal): Promise<ProjectChatEntryRecord[]> {
  const response = await authenticatedFetch(url(projectContextId), { signal })
  if (!response.ok) throw new Error(`The chat could not be read (HTTP ${response.status}).`)
  return projectChatResponseSchema.parse(await response.json()).entries
}

async function appendProjectChat(projectContextId: string, entries: readonly { projectChatEntryId: string; entry: ProjectChatEntry }[]) {
  const response = await authenticatedFetch(url(projectContextId), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ entries }),
  })
  if (!response.ok) throw new Error(`The chat could not be saved (HTTP ${response.status}).`)
}

async function clearProjectChat(projectContextId: string) {
  const response = await authenticatedFetch(url(projectContextId), { method: 'DELETE' })
  if (!response.ok) throw new Error(`The conversation could not be cleared (HTTP ${response.status}).`)
}

async function deleteProjectChatEntry(projectContextId: string, entryId: string) {
  const response = await authenticatedFetch(url(projectContextId, entryId), { method: 'DELETE' })
  // Already gone is what was asked.
  if (!response.ok && response.status !== 404) throw new Error(`The chat entry could not be removed (HTTP ${response.status}).`)
}

export type ProjectChatTransport = {
  list(projectContextId: string, signal: AbortSignal): Promise<readonly { id: string; entry: ProjectChatEntry }[]>
  append(projectContextId: string, entries: readonly { id: string; entry: ProjectChatEntry }[]): Promise<void>
  remove?(projectContextId: string, entryId: string): Promise<void>
  updateProposal?(projectContextId: string, entryId: string, status: 'pending' | 'accepted' | 'discarded'): Promise<void>
  clear(projectContextId: string): Promise<void>
}

export type ProjectChatLog = {
  /** The stored chat when it was read, oldest first; null while it is read, or where there is no project to keep it. */
  readonly loaded: readonly { id: string; entry: ProjectChatEntry }[] | null
  /** Some of the chat could not be saved; it is tried again with the next entry. */
  readonly unsaved: boolean
  /** Keeps entries after everything kept before them, in order; each keeps the ID given. */
  keep(entries: readonly { id: string; entry: ProjectChatEntry }[]): void
  remove(id: string): void
  /** Drains all queued and in-flight project-chat writes, rejecting if a retryable write fails. */
  flush(): Promise<void>
  /** True while project-chat appends, deletes, or retryable errors remain pending. */
  hasPending?(): boolean
  /** Clears the stored chat once every write before it is done; what is queued unsent never goes. Rejects, keeping
   *  the stored chat, when the clear fails. Without a project there is nothing stored to clear. */
  clear(): Promise<void>
}

export type ProjectChatLogOptions = {
  /** Called after entries are actually committed to storage (in dispatch order). */
  onCommitted?: (entries: readonly { id: string; entry: ProjectChatEntry }[]) => void
  /** Called when an append is permanently rejected (e.g. `secret_in_message`) and dropped without requeuing. */
  onRejected?: (entries: readonly { id: string; entry: ProjectChatEntry }[], error: unknown) => void
}

/** True when a project-chat write was permanently rejected (such as containing a configured API key) and must never be retried. */
export function isNonRetryableProjectChatError(err: unknown): boolean {
  if (typeof err === 'string') return err === 'secret_in_message'
  if (typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === 'secret_in_message') {
    return true
  }
  if (err instanceof Error) {
    return err.message === 'secret_in_message' || /remove the api key/i.test(err.message)
  }
  return false
}

/**
 * A Project Context's stored chat: read once, then appended to in the order things are said. Writes go one after
 * another, so the stored order is the order kept here; one that fails transiently stays queued and goes again with
 * the next, its IDs making a repeat harmless, while permanently rejected writes (e.g. `secret_in_message`) are
 * dropped immediately and reported via `onRejected`.
 */
export function useProjectChatLog(
  projectContextId: string | null,
  transport?: ProjectChatTransport,
  options?: ProjectChatLogOptions,
): ProjectChatLog {
  const [loaded, setLoaded] = useState<ProjectChatLog['loaded']>(null)
  const [unsaved, setUnsaved] = useState(false)
  // Store each `keep(...)` call as its own atomic group so a later rejected entry (e.g. secret/auth URL)
  // never gets merged into and permanently drops an unrelated earlier queued entry waiting for retry.
  type QueuedGroup = { id: string; entry: ProjectChatEntry }[]
  const queue = useRef<QueuedGroup[]>([])
  const pendingDeletesRef = useRef<string[]>([])
  const clearAbortedRef = useRef<Map<number, QueuedGroup[]>>(new Map())
  const clearAbortedDeletesRef = useRef<Map<number, string[]>>(new Map())
  const dispatchedIdsRef = useRef(new Set<string>())
  const removedIdsRef = useRef(new Set<string>())
  const lastWriteErrorRef = useRef<unknown>(null)
  const inFlightCountRef = useRef(0)
  const writing = useRef<Promise<void>>(Promise.resolve())
  const clearGenRef = useRef(0)
  const clearEpochRef = useRef(0)
  const loadAbortRef = useRef<AbortController | null>(null)
  const lastCommittedDocRef = useRef<string | null>(null)
  const transportRef = useRef(transport)
  const onCommittedRef = useRef(options?.onCommitted)
  const onRejectedRef = useRef(options?.onRejected)
  useEffect(() => {
    transportRef.current = transport
    onCommittedRef.current = options?.onCommitted
    onRejectedRef.current = options?.onRejected
  })

  useEffect(() => {
    if (!projectContextId) return
    const controller = new AbortController()
    loadAbortRef.current = controller
    const loadClearEpoch = clearEpochRef.current
    const load = transportRef.current
      ? transportRef.current.list(projectContextId, controller.signal)
      : readProjectChat(projectContextId, controller.signal)
          .then((records) => records.map(({ projectChatEntryId, entry }) => ({ id: projectChatEntryId, entry })))
    load
      .then((entries) => {
        if (controller.signal.aborted || clearEpochRef.current !== loadClearEpoch) return
        if (lastCommittedDocRef.current === null) {
          const lastDoc = entries.findLast((item) => item.entry.kind === 'document')
          if (lastDoc?.entry.kind === 'document') {
            lastCommittedDocRef.current = lastDoc.entry.sourceDocumentId
          }
        }
        setLoaded(entries)
      })
      // An unreadable chat starts empty here; what is said now is still kept.
      .catch(() => {
        if (!controller.signal.aborted && clearEpochRef.current === loadClearEpoch) setLoaded([])
      })
    return () => {
      if (loadAbortRef.current === controller) loadAbortRef.current = null
      controller.abort()
      clearEpochRef.current += 1
      lastCommittedDocRef.current = null
    }
  }, [projectContextId])

  const scheduleFlush = useCallback((retryAppends = true) => {
    if (!projectContextId) return
    inFlightCountRef.current += 1
    writing.current = writing.current.then(async () => {
      let lastClearGen = clearGenRef.current
      let appendFailed = false
      try {
        while ((retryAppends && !appendFailed && queue.current.length > 0) || pendingDeletesRef.current.length > 0) {
          if (retryAppends && !appendFailed && queue.current.length > 0) {
            const flushClearGen = clearGenRef.current
            lastClearGen = flushClearGen
            const activeTransport = transportRef.current
            // When using an external transport (e.g. Desktop IPC with atomic secret screening), drain ONE
            // logical group per append call so a later rejected entry can never drop an earlier queued group.
            // Over Studio HTTP, coalesce consecutive groups up to PROJECT_CHAT_APPEND_LIMIT into one POST.
            const takenGroups: QueuedGroup[] = [queue.current.shift()!]
            if (!activeTransport) {
              let count = takenGroups[0]!.length
              while (queue.current.length > 0 && count + queue.current[0]!.length <= PROJECT_CHAT_APPEND_LIMIT) {
                const nextGroup = queue.current.shift()!
                takenGroups.push(nextGroup)
                count += nextGroup.length
              }
            }
            const rawBatch = takenGroups.flat()
            const filteredBatch = rawBatch.filter((item) => !removedIdsRef.current.has(item.id))
            // Deduplicate document markers at dispatch time against the last actually-committed document
            // (and within the group), never optimistically before persistence succeeds.
            const batch: { id: string; entry: ProjectChatEntry }[] = []
            let effectiveDoc = lastCommittedDocRef.current
            for (const item of filteredBatch) {
              if (item.entry.kind === 'document') {
                if (item.entry.sourceDocumentId === effectiveDoc) continue
                effectiveDoc = item.entry.sourceDocumentId
              }
              batch.push(item)
            }
            if (batch.length === 0) continue
            lastWriteErrorRef.current = null
            for (const item of batch) dispatchedIdsRef.current.add(item.id)
            try {
              if (activeTransport) {
                await activeTransport.append(projectContextId, batch)
              } else {
                await appendProjectChat(projectContextId, batch.map(({ id, entry }) => ({ projectChatEntryId: id, entry })))
              }
              for (const item of batch) {
                if (item.entry.kind === 'document') {
                  lastCommittedDocRef.current = item.entry.sourceDocumentId
                }
              }
              onCommittedRef.current?.(batch)
            } catch (error) {
              const surviving = batch.filter((item) => !removedIdsRef.current.has(item.id))
              const survivingGroups = takenGroups
                .map((group) => group.filter((item) => !removedIdsRef.current.has(item.id)))
                .filter((group) => group.length > 0)
              // If Clear conversation ran while this write was in flight, hold retryable entries until Clear settles:
              // a successful Clear discards them (ADR 0029), while a failed Clear restores them (ADR 0028).
              if (flushClearGen !== clearGenRef.current) {
                if (!isNonRetryableProjectChatError(error) && survivingGroups.length > 0) {
                  const stashed = clearAbortedRef.current.get(clearGenRef.current) ?? []
                  stashed.push(...survivingGroups)
                  clearAbortedRef.current.set(clearGenRef.current, stashed)
                }
                return
              }
              if (isNonRetryableProjectChatError(error)) {
                const rejectedId = typeof error === 'object' && error !== null && 'rejectedId' in error
                  ? (error as { rejectedId?: unknown }).rejectedId
                  : undefined
                const rejectedIndex = typeof rejectedId === 'string'
                  ? batch.findIndex((item) => item.id === rejectedId)
                  : -1
                if (rejectedIndex >= 0) {
                  const committedBefore = batch.slice(0, rejectedIndex)
                  for (const item of committedBefore) {
                    if (item.entry.kind === 'document') {
                      lastCommittedDocRef.current = item.entry.sourceDocumentId
                    }
                  }
                  if (committedBefore.length > 0) onCommittedRef.current?.(committedBefore)
                  const rejected = batch[rejectedIndex]!
                  if (rejected.entry.kind === 'document') {
                    // A rejected document marker invalidates every following entry attributed to it in this
                    // group up to the next document marker — never re-queue them without their marker.
                    let nextDocIndex = rejectedIndex + 1
                    while (nextDocIndex < batch.length && batch[nextDocIndex]!.entry.kind !== 'document') {
                      nextDocIndex += 1
                    }
                    const dropped = batch.slice(rejectedIndex, nextDocIndex)
                    const remaining = batch.slice(nextDocIndex).filter((item) => !removedIdsRef.current.has(item.id))
                    if (remaining.length > 0) queue.current.unshift(remaining)
                    const reportDropped = dropped.filter((item) => !removedIdsRef.current.has(item.id))
                    if (reportDropped.length > 0) onRejectedRef.current?.(reportDropped, error)
                  } else {
                    const remaining = batch.slice(rejectedIndex + 1).filter((item) => !removedIdsRef.current.has(item.id))
                    if (remaining.length > 0) queue.current.unshift(remaining)
                    if (!removedIdsRef.current.has(rejected.id)) onRejectedRef.current?.([rejected], error)
                  }
                } else {
                  const reportDropped = batch.filter((item) => !removedIdsRef.current.has(item.id))
                  if (reportDropped.length > 0) onRejectedRef.current?.(reportDropped, error)
                }
                continue
              }
              if (surviving.length === 0) continue
              lastWriteErrorRef.current = error
              queue.current.unshift(...(survivingGroups.length > 0 ? survivingGroups : [surviving]))
              setUnsaved(true)
              appendFailed = true
              return
            }
            continue
          }

          if (pendingDeletesRef.current.length > 0) {
            const flushClearGen = clearGenRef.current
            lastClearGen = flushClearGen
            const deleteId = pendingDeletesRef.current.shift()!
            try {
              const activeTransport = transportRef.current
              if (activeTransport) {
                if (activeTransport.remove) await activeTransport.remove(projectContextId, deleteId)
              } else {
                await deleteProjectChatEntry(projectContextId, deleteId)
              }
            } catch (error) {
              if (flushClearGen !== clearGenRef.current) {
                const stashed = clearAbortedDeletesRef.current.get(clearGenRef.current) ?? []
                if (!stashed.includes(deleteId)) stashed.push(deleteId)
                clearAbortedDeletesRef.current.set(clearGenRef.current, stashed)
                return
              }
              if (!pendingDeletesRef.current.includes(deleteId)) {
                pendingDeletesRef.current.unshift(deleteId)
              }
              lastWriteErrorRef.current = error
              setUnsaved(true)
              return
            }
          }
        }
        if (
          lastClearGen === clearGenRef.current
          && queue.current.length === 0
          && pendingDeletesRef.current.length === 0
        ) {
          lastWriteErrorRef.current = null
          setUnsaved(false)
        }
      } finally {
        inFlightCountRef.current = Math.max(0, inFlightCountRef.current - 1)
      }
    })
  }, [projectContextId])

  const flush = useCallback(async () => {
    if (!projectContextId) return
    while (true) {
      if (queue.current.length > 0 || pendingDeletesRef.current.length > 0) scheduleFlush(true)
      const pending = writing.current
      await pending
      if (lastWriteErrorRef.current !== null) {
        const err = lastWriteErrorRef.current
        throw err instanceof Error ? err : new Error(typeof err === 'string' && err ? err : 'The conversation could not be saved.')
      }
      if (queue.current.length === 0 && pendingDeletesRef.current.length === 0 && writing.current === pending) return
    }
  }, [projectContextId, scheduleFlush])

  const hasPending = useCallback(
    () => inFlightCountRef.current > 0 || queue.current.length > 0 || pendingDeletesRef.current.length > 0 || lastWriteErrorRef.current !== null,
    [],
  )

  const keep = useCallback((entries: readonly { id: string; entry: ProjectChatEntry }[]) => {
    if (!projectContextId || entries.length === 0) return
    for (let offset = 0; offset < entries.length; offset += PROJECT_CHAT_APPEND_LIMIT) {
      queue.current.push(entries.slice(offset, offset + PROJECT_CHAT_APPEND_LIMIT))
    }
    scheduleFlush(true)
  }, [scheduleFlush, projectContextId])

  const remove = useCallback((id: string) => {
    if (!projectContextId) return
    removedIdsRef.current.add(id)
    let foundInQueue = false
    const nextQueue: QueuedGroup[] = []
    for (const group of queue.current) {
      const hadPayload = group.some((item) => item.entry.kind !== 'document')
      const filtered = group.filter((item) => item.id !== id)
      if (filtered.length !== group.length) foundInQueue = true
      if (filtered.length === 0) continue
      // Drop an unsent document marker if its sole paired payload entry was removed before dispatch.
      if (hadPayload && filtered.every((item) => item.entry.kind === 'document')) continue
      nextQueue.push(filtered)
    }
    queue.current = nextQueue
    const wasQueuedUnsent = foundInQueue && !dispatchedIdsRef.current.has(id)
    if (wasQueuedUnsent) {
      if (queue.current.length === 0 && pendingDeletesRef.current.length === 0 && inFlightCountRef.current === 0) {
        lastWriteErrorRef.current = null
        setUnsaved(false)
      }
      return
    }
    // Already persisted, currently in flight, or previously dispatched and requeued after an ambiguous failure:
    // queue a durable, retryable server delete so reopening never resurrects the entry.
    if (!pendingDeletesRef.current.includes(id)) {
      pendingDeletesRef.current.push(id)
    }
    scheduleFlush(false)
  }, [projectContextId, scheduleFlush])

  const clear = useCallback(async () => {
    if (!projectContextId) return
    // Invalidate any in-flight flush catch handler so failed writes from before Clear cannot resurrect entries.
    const clearGen = ++clearGenRef.current
    // Drops what was never sent; a write on its way finishes first, so nothing lands after the clear.
    const dropped = queue.current.splice(0)
    const droppedDeletes = pendingDeletesRef.current.splice(0)
    const cleared = writing.current.then(() => {
      const activeTransport = transportRef.current
      return activeTransport ? activeTransport.clear(projectContextId) : clearProjectChat(projectContextId)
    })
    writing.current = cleared.catch(() => {})
    try {
      await cleared
    } catch (error) {
      // Still stored: restore both any in-flight batch/delete that failed during Clear and what was queued before Clear
      // (excluding removed entries, unless superseded by a newer clear), marking unsaved so the next write retries (ADR 0028).
      const failedInFlight = clearAbortedRef.current.get(clearGen) ?? []
      clearAbortedRef.current.delete(clearGen)
      const failedInFlightDeletes = clearAbortedDeletesRef.current.get(clearGen) ?? []
      clearAbortedDeletesRef.current.delete(clearGen)
      const restored: QueuedGroup[] = []
      for (const group of [...failedInFlight, ...dropped]) {
        const filtered = group.filter((item) => !removedIdsRef.current.has(item.id))
        if (filtered.length > 0) restored.push(filtered)
      }
      const restoredDeletes = [...failedInFlightDeletes, ...droppedDeletes]
      if (clearGen === clearGenRef.current) {
        if (restored.length > 0) queue.current.unshift(...restored)
        for (let i = restoredDeletes.length - 1; i >= 0; i -= 1) {
          const deleteId = restoredDeletes[i]!
          if (!pendingDeletesRef.current.includes(deleteId)) pendingDeletesRef.current.unshift(deleteId)
        }
        if (restored.length > 0 || restoredDeletes.length > 0) setUnsaved(true)
      }
      throw error
    }
    clearAbortedRef.current.delete(clearGen)
    clearAbortedDeletesRef.current.delete(clearGen)
    clearEpochRef.current += 1
    loadAbortRef.current?.abort()
    loadAbortRef.current = null
    if (clearGen === clearGenRef.current) {
      removedIdsRef.current.clear()
      dispatchedIdsRef.current.clear()
      lastCommittedDocRef.current = null
      lastWriteErrorRef.current = null
      setLoaded([])
      setUnsaved(false)
    }
  }, [projectContextId])

  return { loaded: projectContextId ? loaded : null, unsaved, keep, remove, flush, hasPending, clear }
}
