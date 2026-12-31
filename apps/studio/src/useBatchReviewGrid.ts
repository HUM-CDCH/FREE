import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { DurablePage } from 'extraction/durable-types'
import {
  reviewableMember,
  type BatchExtraction,
  type BatchExtractionMember,
} from '../shared/batchExtraction.contract'
import { defaultHttpDurableApi, useDurableApi, type DurableApi } from './durableApi'
import { readDurable } from './durableExtractionApi'
import { reviewState } from './durableRailModel'
import { decisionBody, finalizable, type GridAction, type GridValue } from './batchReviewGrid'

export type MemberGridState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; page: DurablePage; saving: boolean; error: string | null }

/** One decision the grid saves: a value of a member, at that member's shown results. */
export type GridDecision = { extractionId: string; value: GridValue; action: GridAction; edited?: unknown }

/** At most this many members are read, or saved to, at once. */
const CONCURRENCY = 4

/** Runs `work` over `items`, at most `limit` at a time. */
async function pool<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>) {
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await work(items[next++]!)
    }),
  )
}


const failureText = (error: unknown, fallback: string) =>
  error instanceof Error ? error.message : fallback

async function readMemberPage(
  durableApi: DurableApi,
  id: string,
  signal?: AbortSignal,
): Promise<DurablePage> {
  if (durableApi === defaultHttpDurableApi) {
    const { page, pageError } = await readDurable(id, signal)
    if (pageError) throw pageError
    if (!page) throw new Error('The saved results could not be read.')
    return page
  }
  const state = await durableApi.readHead(id, signal)
  if (state.snapshotVersion === 0) {
    throw new Error('No saved values to review.')
  }
  return durableApi.readValues(
    id,
    { snapshotVersion: state.snapshotVersion, feedbackVersion: state.feedbackVersion },
    signal,
  )
}

/** A member with saved values joins the grid once its run completed or settled (a member stopped or failed partway
 *  included), as the document's Results and the chat review it: a running one's values still change. */
export const gridMember = (member: BatchExtractionMember) => reviewableMember(member)

/**
 * The grid's view of a batch: each completed member's latest saved results, read once and again after a decision on
 * it. A decision saves at once, as a revisioned correction of one value, as the document's review does; finalizing
 * names one member's shown results and Decision Version.
 */
export function useBatchReviewGrid(
  batch: BatchExtraction,
  onFinalized?: () => void,
) {
  const durableApi = useDurableApi()
  const [read, setMembers] = useState<ReadonlyMap<string, MemberGridState>>(new Map())
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const update = useCallback(
    (id: string, next: (previous: MemberGridState | undefined) => MemberGridState) => {
      if (mounted.current) setMembers((current) => new Map(current).set(id, next(current.get(id))))
    },
    [],
  )

  /** Reads one member's latest results; a failed read of a member already shown keeps it and says why. */
  const load = useCallback(
    async (id: string, signal?: AbortSignal) => {
      try {
        const page = await readMemberPage(durableApi, id, signal)
        if (!signal?.aborted) {
          update(id, (previous) => ({
            status: 'ready',
            page,
            saving: false,
            error: previous?.status === 'ready' ? previous.error : null,
          }))
        }
      } catch (error) {
        if (signal?.aborted) return
        const message = failureText(error, 'The saved results could not be read.')
        update(id, (previous) =>
          previous?.status === 'ready'
            ? { ...previous, saving: false, error: message }
            : { status: 'error', message },
        )
      }
    },
    [durableApi, update],
  )

  // A member is read again when the batch says it changed: its run's status (a resumed one may save more), or finalized
  // elsewhere. The grid holds the batch's reviewable members only, each shown as loading until its first read.
  const eligible = batch.members.filter(gridMember)
  const memberKey = JSON.stringify(
    eligible.map((member) => [member.extractionId, member.currentReview, member.executionStatus,
      member.resultSchemaRevisionId, member.resultReviewed]),
  )
  useEffect(() => {
    const controller = new AbortController()
    const ids = (JSON.parse(memberKey) as [string, unknown][]).map(([id]) => id)
    void pool(ids, CONCURRENCY, (id) => load(id, controller.signal))
    return () => controller.abort()
  }, [memberKey, load])
  const members = useMemo<ReadonlyMap<string, MemberGridState>>(
    () =>
      new Map(
        (JSON.parse(memberKey) as [string, unknown][]).map(([id]) => [
          id,
          read.get(id) ?? { status: 'loading' },
        ]),
      ),
    [memberKey, read],
  )

  const setSaving = useCallback(
    (ids: Iterable<string>) => {
      for (const id of ids) {
        update(id, (previous) =>
          previous?.status === 'ready' ? { ...previous, saving: true, error: null } : previous!,
        )
      }
    },
    [update],
  )

  /** Saves decisions, one member's in order and at most CONCURRENCY members at once, then reads each member again. A
   *  refused decision (a conflict, a value that changed) stops that member's and is said on its row. */
  const decide = useCallback(
    async (decisions: readonly GridDecision[]) => {
      const byMember = new Map<string, GridDecision[]>()
      for (const decision of decisions) {
        byMember.set(decision.extractionId, [
          ...(byMember.get(decision.extractionId) ?? []),
          decision,
        ])
      }
      setSaving(byMember.keys())
      let changedReview = false
      await pool([...byMember], CONCURRENCY, async ([id, own]) => {
        const state = members.get(id)
        if (state?.status !== 'ready') return
        let failure: string | null = null
        for (const { value, action, edited } of own) {
          try {
            await durableApi.saveCorrection(
              id,
              value.id,
              decisionBody(value, state.page.snapshotVersion, action, edited),
            )
            if (reviewState(state.page) === 'reviewed') changedReview = true
          } catch (error) {
            failure = failureText(error, 'Unable to save the decision.')
            break
          }
        }
        await load(id)
        if (failure) {
          update(id, (previous) =>
            previous?.status === 'ready' ? { ...previous, error: failure } : previous!,
          )
        }
      })
      // One successful correction invalidates a review, even if a later
      // value in this same action failed. A completed batch no longer polls.
      if (changedReview) onFinalized?.()
    },
    [durableApi, members, load, setSaving, update, onFinalized],
  )

  /** Finalizes one member's shown results and Decision Version: an explicit action on that named pair. */
  const finalize = useCallback(
    async (id: string) => {
      const state = members.get(id)
      if (state?.status !== 'ready' || !finalizable(state.page)) return
      setSaving([id])
      try {
        await durableApi.finalize(id, {
          snapshotVersion: state.page.snapshotVersion,
          feedbackVersion: state.page.feedbackVersion,
        })
        await load(id)
        onFinalized?.()
      } catch (error) {
        const message = failureText(error, 'Unable to save the review.')
        await load(id)
        update(id, (previous) =>
          previous?.status === 'ready' ? { ...previous, error: message } : previous!,
        )
      }
    },
    [durableApi, members, load, setSaving, update, onFinalized],
  )

  const retry = useCallback(
    (id: string) => {
      update(id, (previous) => (previous?.status === 'ready' ? previous : { status: 'loading' }))
      void load(id)
    },
    [load, update],
  )

  const pages = useMemo(
    () =>
      [...members.values()].flatMap((state) => (state.status === 'ready' ? [state.page] : [])),
    [members],
  )
  return { members, pages, decide, finalize, retry }
}
