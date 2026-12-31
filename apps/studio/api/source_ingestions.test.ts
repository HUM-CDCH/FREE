import { workflowBoot } from '../server/workflowQuiescence.js'
import type { WorkflowStatus } from '@dbos-inc/dbos-sdk'
import { describe, expect, it, vi } from 'vitest'
import { sourceIngestionListingSchema } from '../shared/sourceDocumentIngestion.contract'
import type { ConversionQueue } from './_conversion_queue.js'
import { attemptOf, type IngestionAttempt } from './_source_ingestion_outcome.js'
import {
  createSourceIngestionDismissal,
  createSourceIngestionListing,
  FAILURE_RETENTION_MS,
  liveEstimates,
  projectIngestions,
  RECENT_SUCCESS_MS,
} from './source_ingestions.js'

const ACCOUNT = '52000000-0000-4000-8009-000000000001'
const PROJECT = '52000000-0000-4000-8000-000000000001'
const NOW = Date.parse('2026-09-27T12:00:00.000Z')
const attempt = (n: number) => `52000000-0000-4000-8001-0000000000${n.toString(16).padStart(2, '0')}`

/** One `ingestSource` workflow as DBOS lists it. */
function row(n: number, status: string, overrides: Partial<WorkflowStatus> & { sha?: string } = {}): WorkflowStatus {
  const { sha, ...rest } = overrides
  return {
    workflowID: `ingest:${PROJECT}:${attempt(n)}`,
    status,
    workflowName: 'ingestSource',
    workflowClassName: '',
    authenticatedUser: ACCOUNT,
    input: [{ projectContextId: PROJECT, attemptId: attempt(n), owner: ACCOUNT, originalName: `paper-${n}.pdf`, sourceSha256: sha ?? `sha-${n}` }],
    createdAt: NOW - 60_000 + n,
    priority: 0,
    attributes: { projectContextId: PROJECT },
    ...rest,
  }
}
const doc = (n: number) => `52000000-0000-4000-8002-0000000000${String(n).padStart(2, '0')}`
const ok = (n: number) => ({
  ok: true, pageCount: 3,
  sourceDocument: { sourceDocumentId: doc(n), name: `paper-${n}.pdf`, createdAt: '2026-09-27T11:59:00.000Z', sourceRepresentationId: '52000000-0000-4000-8003-000000000001', revisionNumber: 1 },
})
const refused = { ok: false, status: 422, code: 'source_ingestion_failed', message: 'kei refused the PDF.' }
const attempts = (...statuses: WorkflowStatus[]): IngestionAttempt[] => statuses.map((status) => attemptOf(status, PROJECT)!)
const project = (input: Partial<Parameters<typeof projectIngestions>[0]> & { attempts: IngestionAttempt[] }) =>
  projectIngestions({ projectContextId: PROJECT, named: new Set(), published: new Map(), nowMs: NOW, ...input })

type Reads = {
  live?: WorkflowStatus[]; terminal?: WorkflowStatus[]; named?: WorkflowStatus[]; published?: Map<string, string>
  queue?: () => Promise<ConversionQueue>
}
const emptyQueue = async (): Promise<ConversionQueue> => ({ msPerPage: null, typicalPages: new Map(), lanes: new Map() })
function handlers(reads: Reads = {}, owns: () => Promise<boolean> = async () => true) {
  const calls: string[] = []
  const client = {
    listWorkflows: vi.fn(async (input: { status?: unknown; workflowIDs?: unknown }) => {
      const which = input.workflowIDs ? 'named' : Array.isArray(input.status) && input.status.includes('PENDING') ? 'live' : 'terminal'
      calls.push(which)
      return reads[which as 'live' | 'terminal' | 'named'] ?? []
    }),
  }
  const store = {
    researcherAccountId: ACCOUNT,
    modelOperationScopeExists: vi.fn(owns),
    findSourceDocumentIdsByContent: vi.fn(async () => reads.published ?? new Map<string, string>()),
    findSourceDocumentByContent: vi.fn(async () => null),
  }
  return { client, store, calls, GET: createSourceIngestionListing(store, () => client as never, () => NOW, reads.queue ?? emptyQueue) }
}
const get = (projectContextId: string, named: string[] = []) =>
  new Request(`http://local.test/api/project-contexts/${projectContextId}/source-ingestions${named.length ? `?${named.map((id) => `workflowId=${encodeURIComponent(id)}`).join('&')}` : ''}`)

describe('GET /api/project-contexts/:id/source-ingestions', () => {
  it('reads live work, then terminal work of the last thirty days, then the named IDs, in that order', async () => {
    const named = `ingest:${PROJECT}:${attempt(9)}`
    const { GET, client, calls } = handlers({ live: [row(1, 'PENDING')] })
    const response = await GET(get(PROJECT, [named]))
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const scope = { workflowName: 'ingestSource', attributes: { projectContextId: PROJECT }, authenticatedUser: ACCOUNT, loadInput: true }
    expect(calls).toEqual(['live', 'terminal', 'named'])
    expect(client.listWorkflows).toHaveBeenNthCalledWith(1, { ...scope, status: ['ENQUEUED', 'DELAYED', 'PENDING'], loadOutput: false })
    expect(client.listWorkflows).toHaveBeenNthCalledWith(2, {
      ...scope, status: ['SUCCESS', 'ERROR', 'CANCELLED', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'], loadOutput: true,
      completedAfter: new Date(NOW - FAILURE_RETENTION_MS).toISOString(),
    })
    expect(client.listWorkflows).toHaveBeenNthCalledWith(3, { workflowIDs: [named], loadInput: true, loadOutput: true })
  })

  it('a workflow that completes between the live and terminal reads is still listed once, as its terminal record', async () => {
    const { GET } = handlers({ live: [], terminal: [row(1, 'SUCCESS', { output: ok(1), completedAt: NOW - 10 })] })
    const body = sourceIngestionListingSchema.parse(await (await GET(get(PROJECT))).json())
    expect(body.ingestions.map((ingestion) => ingestion.status)).toEqual(['succeeded'])
  })

  it('answers a named ID at any age, and names absent or foreign IDs in absent', async () => {
    const old = row(1, 'SUCCESS', { output: ok(1), completedAt: NOW - 40 * 24 * 3600_000 })
    const foreign = row(2, 'ERROR', { authenticatedUser: 'someone-else' })
    const { GET } = handlers({ named: [old, foreign] })
    const gone = `ingest:${PROJECT}:${attempt(3)}`
    const body = sourceIngestionListingSchema.parse(await (await GET(get(PROJECT, [old.workflowID, foreign.workflowID, gone]))).json())
    expect(body.ingestions).toEqual([expect.objectContaining({ workflowId: old.workflowID, status: 'succeeded' })])
    expect(body.absent.sort()).toEqual([foreign.workflowID, gone].sort())
  })

  it('refuses more than fifty named IDs with 422', async () => {
    const ids = Array.from({ length: 51 }, (_, n) => `ingest:${PROJECT}:${n}`)
    expect((await handlers().GET(get(PROJECT, ids))).status).toBe(422)
  })

  it.each([0, 3_000])('keeps the most recently submitted failure if the database clock rolls back %d ms', async rollback => {
    const older = row(9, 'ERROR', { sha: 'same', createdAt: NOW - 4_000,
      attributes: { projectContextId: PROJECT, studioStartedAt: NOW - 9_000, submittedAfterMs: 5_000 } })
    const newer = row(2, 'ERROR', { sha: 'same', createdAt: NOW - 4_000 - rollback,
      attributes: { projectContextId: PROJECT, studioStartedAt: NOW - 9_000, submittedAfterMs: 6_000 } })
    const { GET } = handlers({ terminal: [newer, older] })
    const listing = sourceIngestionListingSchema.parse(await (await GET(get(PROJECT))).json())
    expect(listing.ingestions).toEqual([expect.objectContaining({ workflowId: newer.workflowID, name: 'paper-2.pdf' })])
  })

  it('uses the database clock across a Studio restart and for attempts without a process timestamp', async () => {
    const older = row(9, 'ERROR', { sha: 'same', createdAt: NOW - 4_000,
      attributes: { projectContextId: PROJECT, studioStartedAt: NOW - 9_000, submittedAfterMs: 8_000 } })
    for (const timing of [{ studioStartedAt: NOW - 3_000, submittedAfterMs: 1_000 }, {}]) {
      const newer = row(2, 'ERROR', { sha: 'same', createdAt: NOW - 2_000, attributes: { projectContextId: PROJECT, ...timing } })
      const { GET } = handlers({ terminal: [newer, older] })
      const listing = sourceIngestionListingSchema.parse(await (await GET(get(PROJECT))).json())
      expect(listing.ingestions.map(entry => entry.workflowId)).toEqual([newer.workflowID])
    }
  })

  it('resolves failed attempts against published content in one store read', async () => {
    const { GET, store } = handlers({ terminal: [row(1, 'ERROR', { completedAt: NOW - 10, sha: 'published' }), row(2, 'PENDING')] })
    await GET(get(PROJECT))
    expect(store.findSourceDocumentIdsByContent).toHaveBeenCalledExactlyOnceWith(PROJECT, ['published'])
  })

  it('answers 404 without reading DBOS or documents when the account does not own the project', async () => {
    const { GET, client, store } = handlers({ live: [row(1, 'PENDING')] }, async () => false)
    expect((await GET(get(PROJECT))).status).toBe(404)
    expect(client.listWorkflows).not.toHaveBeenCalled()
    expect(store.findSourceDocumentIdsByContent).not.toHaveBeenCalled()
  })

  it('answers 422 for a non-canonical project ID and 503 when DBOS is unavailable', async () => {
    expect((await handlers().GET(get('not-a-uuid'))).status).toBe(422)
    const { GET, client } = handlers()
    client.listWorkflows.mockRejectedValueOnce(new Error('connection refused'))
    expect((await GET(get(PROJECT))).status).toBe(503)
  })

  it('skips an unreadable record and warns once per read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { GET } = handlers({ live: [row(1, 'PENDING', { input: undefined }), row(2, 'PENDING', { workflowName: 'reprocessSource' }), row(4, 'PENDING')] })
    const body = sourceIngestionListingSchema.parse(await (await GET(get(PROJECT))).json())
    expect(body.ingestions.map((ingestion) => ingestion.name)).toEqual(['paper-4.pdf'])
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })
})

describe('projectIngestions', () => {
  it('maps each DBOS record to one listed state, oldest first', () => {
    const at = NOW - 1000
    const listed = project({ attempts: attempts(
      row(1, 'ENQUEUED'), row(2, 'DELAYED'), row(3, 'PENDING'),
      row(4, 'SUCCESS', { output: ok(4), completedAt: at }),
      row(5, 'SUCCESS', { output: refused, completedAt: at }),
      row(6, 'ERROR', { completedAt: at }),
      row(7, 'CANCELLED', { completedAt: at }),
      row(8, 'MAX_RECOVERY_ATTEMPTS_EXCEEDED', { completedAt: at }),
    ) })
    expect(listed.map((ingestion) => [ingestion.name, ingestion.status])).toEqual([
      ['paper-1.pdf', 'queued'], ['paper-2.pdf', 'queued'], ['paper-3.pdf', 'parsing'], ['paper-4.pdf', 'succeeded'],
      ['paper-5.pdf', 'failed'], ['paper-6.pdf', 'failed'], ['paper-7.pdf', 'failed'], ['paper-8.pdf', 'failed'],
    ])
    expect(listed[3]).toMatchObject({ sourceDocumentId: doc(4), completedAt: new Date(at).toISOString() })
    expect(listed[4]).toMatchObject({ failure: { code: 'source_ingestion_failed', message: 'kei refused the PDF.' } })
  })

  it('drops an unnamed success older than fifteen minutes but keeps an old failure and old live work', () => {
    const listed = project({ attempts: attempts(
      row(1, 'PENDING', { createdAt: NOW - 40 * 24 * 3600_000 }),
      row(2, 'SUCCESS', { output: ok(2), completedAt: NOW - RECENT_SUCCESS_MS - 1 }),
      row(3, 'SUCCESS', { output: refused, completedAt: NOW - 29 * 24 * 3600_000 }),
    ) })
    expect(listed.map((ingestion) => ingestion.name)).toEqual(['paper-1.pdf', 'paper-3.pdf'])
  })

  it('a newer attempt of the same content supersedes a failure', () => {
    const listed = project({ attempts: attempts(
      row(1, 'SUCCESS', { output: refused, completedAt: NOW - 5000, sha: 'same' }),
      row(2, 'ERROR', { completedAt: NOW - 4000, sha: 'other' }),
      row(3, 'PENDING', { sha: 'same' }),
    ) })
    expect(listed.map((ingestion) => ingestion.name)).toEqual(['paper-2.pdf', 'paper-3.pdf'])
  })

  it('a failure superseded by a newer attempt is not listed, even when that attempt published its content', () => {
    const listed = project({
      attempts: attempts(
        row(1, 'ERROR', { completedAt: NOW - 5000, sha: 'same' }),
        row(2, 'SUCCESS', { output: ok(2), completedAt: NOW - 1000, sha: 'same' }),
      ),
      published: new Map([['same', doc(2)]]),
    })
    expect(listed.map((ingestion) => [ingestion.name, ingestion.status])).toEqual([['paper-2.pdf', 'succeeded']])
  })

  it.each([0, 1000])('lists the actual publication once even if the previous failure sorts %d ms later', skew => {
    const failed = row(2, 'SUCCESS', { output: refused, sha: 'same', createdAt: NOW - 2000 + skew })
    const data = {
      attempts: attempts(failed, row(1, 'SUCCESS', { output: ok(1), sha: 'same', createdAt: NOW - 2000 })),
      published: new Map([['same', doc(1)]]),
    }
    expect(project(data).map(item => item.name)).toEqual(['paper-1.pdf'])
    // A caller tracking its own workflow must still learn that the document was published.
    expect(project({ ...data, named: new Set([failed.workflowID]) }).find(item => item.workflowId === failed.workflowID))
      .toMatchObject({ status: 'succeeded', sourceDocumentId: doc(1) })
  })

  it('keeps the explicit retry after a restore with an earlier database clock', () => {
    const prior = row(9, 'ERROR', { sha: 'same', createdAt: NOW - 4_000 })
    const newer = row(2, 'ERROR', { sha: 'same', createdAt: NOW - 9_000,
      attributes: { projectContextId: PROJECT, retryOf: prior.workflowID, studioStartedAt: NOW - 10_000, submittedAfterMs: 1_000 } })
    expect(project({ attempts: attempts(prior, newer), retained: new Set([newer.workflowID]) })).toMatchObject([
      { workflowId: newer.workflowID, status: 'failed', retryable: true },
    ])
  })

  it('a stopped attempt whose content was published is listed as the success it was', () => {
    const listed = project({
      attempts: attempts(row(1, 'MAX_RECOVERY_ATTEMPTS_EXCEEDED', { completedAt: NOW - 1000, sha: 'published' })),
      published: new Map([['published', doc(7)]]),
    })
    expect(listed).toEqual([expect.objectContaining({ status: 'succeeded', sourceDocumentId: doc(7) })])
  })
})

describe('liveEstimates', () => {
  const SMALL = 'kei-convert-small'
  const LARGE = 'kei-convert-large'
  const sized = (n: number, status: string, pageCount: number | null, lane: string, createdAt = NOW - 60_000 + n) => {
    const base = row(n, status, { createdAt })
    return { ...base, input: [{ ...(base.input as object[])[0], pageCount, lane }] }
  }
  const at = (ms: number) => new Date(ms).toISOString()

  it('queues each lane behind its earlier live attempts, from kei\'s cost per page', () => {
    const estimates = liveEstimates(attempts(
      sized(1, 'PENDING', 10, SMALL, NOW - 30_000), // 20 s + 63 s
      sized(2, 'ENQUEUED', 4, SMALL, NOW - 20_000), // + 45.2 s
      sized(3, 'ENQUEUED', 100, LARGE, NOW - 10_000), // its own lane: 20 s + 630 s
    ), NOW)
    expect(estimates.get(row(1, '').workflowID)).toEqual({ pageCount: 10, estimatedCompletionAt: at(NOW + 53_000) })
    expect(estimates.get(row(2, '').workflowID)).toEqual({ pageCount: 4, estimatedCompletionAt: at(NOW + 98_200) })
    expect(estimates.get(row(3, '').workflowID)).toEqual({ pageCount: 100, estimatedCompletionAt: at(NOW + 640_000) })
  })

  it('an overdue attempt holds back the next one until now, not into the past', () => {
    const estimates = liveEstimates(attempts(
      sized(1, 'PENDING', 1, SMALL, NOW - 600_000),
      sized(2, 'ENQUEUED', 1, SMALL, NOW - 500_000),
    ), NOW)
    expect(estimates.get(row(1, '').workflowID)?.estimatedCompletionAt).toBe(at(NOW - 600_000 + 26_300))
    expect(estimates.get(row(2, '').workflowID)?.estimatedCompletionAt).toBe(at(NOW + 26_300))
  })

  it('gives no estimate to an attempt of unknown size, nor to those behind it, and none to settled work', () => {
    const estimates = liveEstimates(attempts(
      sized(1, 'PENDING', null, LARGE),
      sized(2, 'ENQUEUED', 50, LARGE),
      sized(3, 'SUCCESS', 50, SMALL),
    ), NOW)
    expect(estimates.get(row(1, '').workflowID)).toEqual({})
    expect(estimates.get(row(2, '').workflowID)).toEqual({ pageCount: 50 })
    expect(estimates.has(row(3, '').workflowID)).toBe(false)
  })

  it('with the lanes read, waits behind every project\'s conversions at the calibrated cost', () => {
    const queue: ConversionQueue = {
      msPerPage: 10_000,
      typicalPages: new Map([[SMALL, 8]]),
      lanes: new Map([[SMALL, [
        // Another project's conversion, running for a minute: 20 s + 10 × 10 s from its start.
        { conversionId: 'kei-convert:other-1', createdAt: NOW - 120_000, startedAt: NOW - 60_000, pages: 10 },
        // This project's attempt 1, already on the lane behind it.
        { conversionId: `kei-convert:${row(1, '').workflowID}`, createdAt: NOW - 30_000, startedAt: null, pages: 2 },
        // A conversion of unknown size: the lane's typical 8 pages.
        { conversionId: 'kei-convert:other-2', createdAt: NOW - 20_000, startedAt: null, pages: null },
      ]]]),
    }
    const estimates = liveEstimates(attempts(
      sized(1, 'PENDING', 2, SMALL, NOW - 40_000),
      sized(2, 'ENQUEUED', 3, SMALL, NOW - 10_000), // not on the lane yet
    ), NOW, queue)
    expect(estimates.get(row(1, '').workflowID)).toEqual({ pageCount: 2, estimatedCompletionAt: at(NOW + 60_000 + 40_000) })
    expect(estimates.get(row(2, '').workflowID)).toEqual({
      pageCount: 3, estimatedCompletionAt: at(NOW + 100_000 + 100_000 + 50_000),
    })
  })

  it('reads the lanes only for live work, and still answers when they are unreadable', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const queue = vi.fn(async (): Promise<ConversionQueue> => { throw new Error('kei_dbos is unreachable') })
    expect((await handlers({ terminal: [row(1, 'SUCCESS', { output: ok(1), completedAt: NOW })], queue }).GET(get(PROJECT))).status).toBe(200)
    expect(queue).not.toHaveBeenCalled()
    const listed = await (await handlers({ live: [sized(2, 'PENDING', 2, SMALL, NOW)], queue }).GET(get(PROJECT))).json()
    expect(queue).toHaveBeenCalledOnce()
    expect(listed.ingestions[0]).toEqual(expect.objectContaining({ pageCount: 2, estimatedCompletionAt: at(NOW + 32_600) }))
    warn.mockRestore()
  })

  it('lists the estimate on the live rows', () => {
    const [listed] = project({ attempts: attempts(sized(1, 'PENDING', 2, SMALL, NOW)) })
    expect(listed).toEqual(expect.objectContaining({ status: 'parsing', pageCount: 2, estimatedCompletionAt: at(NOW + 32_600) }))
    expect(sourceIngestionListingSchema.safeParse({ ingestions: [listed], absent: [] }).success).toBe(true)
  })
})

describe('DELETE /api/project-contexts/:id/source-ingestions/:workflowId', () => {
  const BOOT = NOW - 3_600_000
  function dismissal(recorded: WorkflowStatus | undefined, chain: WorkflowStatus[] = recorded ? [recorded] : [], owns: () => Promise<boolean> = async () => true) {
    const client = {
      getWorkflow: vi.fn(async () => recorded),
      listWorkflows: vi.fn(async () => chain),
      deleteWorkflows: vi.fn(async () => {}),
    }
    const store = { researcherAccountId: ACCOUNT, modelOperationScopeExists: vi.fn(owns) }
    const boot = workflowBoot(BOOT, recorded ? [recorded] : [])
    return { client, DELETE: createSourceIngestionDismissal(store, () => client as never, () => boot) }
  }
  const del = (workflowId: string, projectContextId = PROJECT) =>
    new Request(`http://local.test/api/project-contexts/${projectContextId}/source-ingestions/${encodeURIComponent(workflowId)}`, { method: 'DELETE' })
  const id = (n: number) => `ingest:${PROJECT}:${attempt(n)}`

  it('deletes the history of an owned, quiescent failed attempt and answers 204', async () => {
    for (const recorded of [
      row(1, 'SUCCESS', { output: refused }), row(1, 'ERROR'),
      row(1, 'MAX_RECOVERY_ATTEMPTS_EXCEEDED', { updatedAt: BOOT - 1 }), row(1, 'CANCELLED', { updatedAt: BOOT - 1 }),
    ]) {
      const { DELETE, client } = dismissal(recorded)
      const response = await DELETE(del(id(1)))
      expect(response.status).toBe(204)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(client.deleteWorkflows).toHaveBeenCalledExactlyOnceWith([id(1)])
    }
  })

  it('dismisses the whole failed chain of that content, so an older failure cannot reappear', async () => {
    const newest = row(2, 'ERROR', { sha: 'same' })
    const chain = [row(1, 'SUCCESS', { output: refused, sha: 'same' }), newest, row(3, 'ERROR', { sha: 'other' }), row(4, 'SUCCESS', { output: ok(4), sha: 'same' })]
    const { DELETE, client } = dismissal(newest, chain)
    expect((await DELETE(del(id(2)))).status).toBe(204)
    expect(client.listWorkflows).toHaveBeenCalledExactlyOnceWith({
      workflowName: 'ingestSource', attributes: { projectContextId: PROJECT }, authenticatedUser: ACCOUNT,
      status: ['SUCCESS', 'ERROR', 'CANCELLED', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'], loadInput: true, loadOutput: true,
    })
    expect(client.deleteWorkflows).toHaveBeenCalledExactlyOnceWith([id(1), id(2)])
  })

  it('refuses live and succeeded attempts, and deletes nothing when any failure of the chain is not quiescent', async () => {
    const cases: [WorkflowStatus, WorkflowStatus[] | undefined, string][] = [
      [row(1, 'PENDING'), [], 'ingestion_not_dismissible'],
      [row(1, 'SUCCESS', { output: ok(1) }), [], 'ingestion_not_dismissible'],
      [row(1, 'CANCELLED', { updatedAt: BOOT }), undefined, 'ingestion_stopping'],
      [row(2, 'ERROR', { sha: 'same' }), [row(1, 'CANCELLED', { updatedAt: BOOT - 1, sha: 'same' }), row(2, 'ERROR', { sha: 'same' })], 'ingestion_stopping'],
      [row(1, 'MAX_RECOVERY_ATTEMPTS_EXCEEDED', { updatedAt: undefined }), undefined, 'ingestion_stopping'],
      [row(2, 'ERROR', { sha: 'same' }), [row(1, 'CANCELLED', { updatedAt: BOOT + 1, sha: 'same' }), row(2, 'ERROR', { sha: 'same' })], 'ingestion_stopping'],
    ]
    for (const [recorded, chain, code] of cases) {
      const { DELETE, client } = dismissal(recorded, chain ?? [recorded])
      const response = await DELETE(del(recorded.workflowID))
      expect(response.status).toBe(409)
      const { error } = await response.json()
      expect(error.code).toBe(code)
      if (code === 'ingestion_stopping') expect(error.message).toContain('Studio server restarts')
      expect(client.deleteWorkflows).not.toHaveBeenCalled()
    }
  })

  it('answers 204 for an absent attempt and 404 for a foreign, misnamed or cross-project one, deleting nothing', async () => {
    expect((await dismissal(undefined).DELETE(del(id(1)))).status).toBe(204)
    for (const recorded of [row(1, 'ERROR', { authenticatedUser: 'someone-else' }), row(1, 'ERROR', { workflowName: 'reprocessSource' }), row(1, 'ERROR', { attributes: { projectContextId: 'other' } })]) {
      const { DELETE, client } = dismissal(recorded)
      expect((await DELETE(del(id(1)))).status).toBe(404)
      expect(client.deleteWorkflows).not.toHaveBeenCalled()
    }
    const unowned = dismissal(row(1, 'ERROR'), undefined, async () => false)
    expect((await unowned.DELETE(del(id(1)))).status).toBe(404)
    expect(unowned.client.getWorkflow).not.toHaveBeenCalled()
  })

  it('reads a workflow path only as DELETE, and the collection only as GET', async () => {
    expect((await dismissal(undefined).DELETE(new Request(`http://local.test/api/project-contexts/${PROJECT}/source-ingestions`, { method: 'DELETE' }))).status).toBe(404)
    expect((await handlers().GET(new Request(`http://local.test/api/project-contexts/${PROJECT}/source-ingestions/${encodeURIComponent(id(1))}`))).status).toBe(404)
    expect((await dismissal(undefined).DELETE(new Request(`http://local.test/api/project-contexts/${PROJECT}/source-ingestions/%E0%A4%A`, { method: 'DELETE' }))).status).toBe(404)
  })
})
