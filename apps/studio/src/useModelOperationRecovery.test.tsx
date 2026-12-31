// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelOperation } from '../shared/modelOperation.contract'
import type { SchemaRevision } from '../shared/schemaRevision.contract'
import { createSchemaEditorController, durableSchemaPersistence } from './currentSchemaRevision'
import { useModelOperationRecovery } from './useModelOperationRecovery'
import type { SchemaProposalReview } from './useSchemaProposalReview'

const { requestModelKeyResend } = vi.hoisted(() => ({ requestModelKeyResend: vi.fn() }))
vi.mock('./auth/authenticatedFetch', async (importOriginal) => ({
  ...await importOriginal<typeof import('./auth/authenticatedFetch')>(),
  requestModelKeyResend,
}))

const R1 = '51000000-0000-4000-8004-000000000001'
const R2 = '51000000-0000-4000-8004-000000000002'
const uuid = (n: number) => `51000000-0000-4000-8009-0000000000${n.toString(16).padStart(2, '0')}`
const TEMPLATE = { _description: 'One restored record.', restored: 'string' }
type Generation = Extract<ModelOperation, { kind: 'generation' }>
type Proposal = Extract<ModelOperation, { kind: 'proposal' }>

function generation(n: number, status: ModelOperation['status'], over: Partial<Generation> = {}): Generation {
  return {
    kind: 'generation', workflowId: `suggestion:${uuid(n)}`, operationId: uuid(n), status, instruction: `Instruction ${n}`,
    createdAt: new Date(1_700_000_000_000 - n).toISOString(), failure: null, baseSchemaRevisionId: R1,
    template: status === 'SUCCEEDED' ? TEMPLATE : null, sourceCoverage: null, ...over,
  }
}
function proposal(n: number, status: ModelOperation['status'], over: Partial<Proposal> = {}): Proposal {
  return {
    kind: 'proposal', workflowId: `edit:${uuid(n)}`, operationId: uuid(n), status, instruction: `Instruction ${n}`,
    createdAt: new Date(1_700_000_000_000 - n).toISOString(), failure: null, baseSchemaRevisionId: R1,
    // Fields are keyed by node ID: the base revision's nodes carry the IDs the model saw.
    response: status === 'SUCCEEDED'
      ? { status: 'proposed', fields: { 'id-title': { name: 'heading', type: 'string', removed: false } }, additions: [], issues: [] }
      : null,
    ...over,
  }
}
const KEY_MISSING = { code: 'model_key_required', message: 'Send the key.' }

const revision = (revisionNumber: number, name: string): SchemaRevision => ({
  schemaRevisionId: revisionNumber === 1 ? R1 : revisionNumber === 2 ? R2 : `rev-${revisionNumber}`,
  extractionSchemaId: 'schema-1', revisionNumber, origin: 'researcher-edit', createdAt: '2026-08-01T12:00:00.000Z',
  recordDescription: `One ${name} record.`, recordScope: 'document', stabilisedAt: null, schemaNodes: [{ id: `id-${name}`, name, type: 'string' }],
})

/** A fetch answering each listing from `listings` in turn (the last one repeats; a number answers that error status)
 *  and every DELETE with `deleteStatus`. */
function stubFetch(listings: (ModelOperation[] | number)[], deleteStatus = 204) {
  const requests: string[] = []
  let served = 0
  const error = (status: number) =>
    new Response(JSON.stringify({ error: { code: status === 404 ? 'not_found' : 'persistence_unavailable', message: 'Copy.' } }), { status, headers: { 'content-type': 'application/json' } })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    requests.push(`${method} ${url}`)
    if (method === 'DELETE') return deleteStatus === 204 ? new Response(null, { status: 204 }) : error(deleteStatus)
    const listing = listings[Math.min(served, listings.length - 1)] ?? []
    served += 1
    if (typeof listing === 'number') return error(listing)
    return new Response(JSON.stringify({ operations: listing }), { status: 200, headers: { 'content-type': 'application/json' } })
  }))
  return { requests, listings: () => requests.filter((request) => request.startsWith('GET /api/model-operations')).length }
}

function durableSchema(initial: SchemaRevision | null = revision(1, 'site'), saving?: Promise<void>) {
  const appends: number[] = []
  const persistence = durableSchemaPersistence({
    projectContextId: '51000000-0000-4000-8000-000000000001',
    initial,
    debounceMs: 0,
    append: async (_schemaId, expected, sent) => {
      appends.push(expected)
      if (saving) await saving
      return revision(expected + 1, sent.schemaNodes[0]!.name)
    },
    initialize: async (sent) => revision(1, sent.schemaNodes[0]!.name),
    listRevisions: async () => [],
    getRevision: async () => revision(1, 'historical'),
  })
  const schema = createSchemaEditorController(persistence, {
    initialDraft: initial ? { recordDescription: initial.recordDescription, schemaNodes: initial.schemaNodes } : null,
    initialExtractableRevisionId: initial?.schemaRevisionId ?? null,
  })
  return { schema, appends }
}

function reviewFake(): SchemaProposalReview & { start: ReturnType<typeof vi.fn> } {
  return {
    pending: null, acceptedChangeIds: new Set(), replay: null, canApply: false,
    start: vi.fn(), toggle: vi.fn(), apply: vi.fn(), discard: vi.fn(), reset: vi.fn(),
  } as unknown as SchemaProposalReview & { start: ReturnType<typeof vi.fn> }
}

function renderRecovery(schema: ReturnType<typeof durableSchema>['schema'], options: { busy?: boolean } = {}) {
  const proposalReview = reviewFake()
  const messages: string[] = []
  const onReopened = vi.fn()
  const hook = renderHook((props: { busy: boolean }) => useModelOperationRecovery({
    schema, proposalReview, busy: props.busy, appendMessage: (message) => messages.push(message), onReopened,
  }), { initialProps: { busy: options.busy ?? false } })
  return { hook, proposalReview, messages, onReopened }
}

const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

describe('useModelOperationRecovery', () => {
  it('switches running operations and pending proposals with a new template on the same controller', async () => {
    const { schema } = durableSchema(revision(1, 'title'))
    const next = { ...revision(2, 'title'), extractionSchemaId: 'schema-2' }
    const { requests } = stubFetch([[generation(1, 'RUNNING')], [proposal(2, 'SUCCEEDED', { baseSchemaRevisionId: R2 })]])
    const { hook, proposalReview } = renderRecovery(schema)
    await tick(0)
    expect(hook.result.current.running).toHaveLength(1)
    act(() => {
      expect(schema.reconcileServerState(next, { allowSchemaSwitch: true })).toBe('adopted')
    })
    expect(hook.result.current.running).toEqual([])
    await tick(0)
    expect(requests.at(-1)).toContain('extractionSchemaId=schema-2')
    expect(proposalReview.start).toHaveBeenCalledOnce()
    expect(proposalReview.start.mock.calls[0]?.[3]).toBe(R2)
    await tick(2_000)
    expect(requests).toHaveLength(2)
  })

  it('uses the injected store only after hydration and ignores a listing from the previous source', async () => {
    const { schema } = durableSchema(revision(1, 'title'))
    const review = reviewFake()
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const previous = Promise.withResolvers<ModelOperation[]>()
    const old = { list: vi.fn(() => previous.promise), remove: vi.fn() }
    const running = generation(2, 'RUNNING')
    const next = { list: vi.fn(async () => [running, proposal(3, 'SUCCEEDED')]), remove: vi.fn(async () => {}) }
    const hook = renderHook(({ enabled, source }) => useModelOperationRecovery({
      schema, proposalReview: review, busy: false, appendMessage: vi.fn(), enabled, transport: source === 1 ? old : next,
    }), { initialProps: { enabled: false, source: 1 } })
    expect(old.list).not.toHaveBeenCalled()
    hook.rerender({ enabled: true, source: 1 })
    expect(old.list).toHaveBeenCalledOnce()
    hook.rerender({ enabled: true, source: 2 })
    await act(async () => { previous.resolve([generation(1, 'SUCCEEDED')]) })
    expect(schema.snapshot().draft?.schemaNodes[0]?.name).toBe('title')
    expect(review.start).toHaveBeenCalledOnce()
    expect(review.start.mock.calls[0]?.[4]).toBe('edit:' + uuid(3))
    expect(hook.result.current.running).toEqual([running])
    act(() => hook.result.current.stop(running.workflowId))
    expect(next.remove).toHaveBeenCalledExactlyOnceWith(running.workflowId, { stopOnly: true })
    expect(old.remove).not.toHaveBeenCalled()
    hook.rerender({ enabled: false, source: 2 })
    expect(hook.result.current.running).toEqual([])
    await tick(2_000)
    expect(next.list).toHaveBeenCalledOnce()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('polls every 2 s only while a watched operation runs, and stops on unmount', async () => {
    const running = generation(1, 'RUNNING')
    const stub = stubFetch([[running], [running], [generation(1, 'SUCCEEDED', { baseSchemaRevisionId: R2 })]])
    const { schema } = durableSchema()
    const { hook } = renderRecovery(schema)

    await tick(0)
    expect(stub.listings()).toBe(1)
    expect(hook.result.current.running).toEqual([running])
    await tick(2_000)
    expect(stub.listings()).toBe(2)
    await tick(2_000)
    expect(stub.listings()).toBe(3)
    expect(hook.result.current.running).toEqual([])
    await tick(10_000)
    expect(stub.listings()).toBe(3)
    expect(stub.requests[0]).toBe(`GET /api/model-operations?projectContextId=${encodeURIComponent('51000000-0000-4000-8000-000000000001')}&extractionSchemaId=schema-1`)

    const again = stubFetch([[running]])
    const second = renderRecovery(durableSchema().schema)
    await tick(1_000)
    expect(again.listings()).toBe(1)
    second.hook.unmount()
    await tick(10_000)
    expect(again.listings()).toBe(1)
  })

  it('a watched generation that finishes is saved onto its base; one whose base moved meanwhile is dropped', async () => {
    stubFetch([[generation(1, 'RUNNING')], [generation(1, 'SUCCEEDED')]])
    const saved = durableSchema()
    renderRecovery(saved.schema)
    await tick(0)
    await tick(2_000)
    expect(saved.appends).toEqual([1])
    expect(saved.schema.snapshot().draft?.recordDescription).toBe('One restored record.')
    expect(saved.schema.snapshot().extractableSchemaRevisionId).toBe(R2)

    stubFetch([[generation(1, 'RUNNING')], [generation(1, 'SUCCEEDED')]])
    const moved = durableSchema()
    renderRecovery(moved.schema)
    await tick(0)
    moved.schema.commit((current) => [...current, { id: 'year', name: 'year', type: 'number' }], 'edit')
    await tick(0)
    expect(moved.schema.snapshot().extractableSchemaRevisionId).toBe(R2)
    await tick(2_000)
    expect(moved.appends).toEqual([1])
    expect(moved.schema.snapshot().draft?.recordDescription).toBe('One site record.')
  })

  it('a restored generation keeps its declaration of what it did not read', async () => {
    const sourceCoverage = { complete: false as const, sourceCharacters: 50_040, omitted: [{ page: 1, start: 23_000, end: 27_040 }] }
    stubFetch([[generation(1, 'RUNNING')], [generation(1, 'SUCCEEDED', { sourceCoverage })]])
    const saved = durableSchema()
    renderRecovery(saved.schema)
    await tick(0)
    await tick(2_000)
    expect(saved.schema.snapshot().draft?.recordDescription).toBe('One restored record.')
    expect(saved.schema.snapshot().sourceCoverage).toEqual(sourceCoverage)
  })

  it('a restored proposal reopens the review bar through proposalReview.start with its workflow ID', async () => {
    const reopened = proposal(1, 'SUCCEEDED')
    stubFetch([[reopened]])
    const { schema } = durableSchema(revision(1, 'title'))
    const { proposalReview, messages, onReopened } = renderRecovery(schema)

    await tick(100)

    expect(proposalReview.start).toHaveBeenCalledOnce()
    const [derived, original, draftVersion, base, workflowId] = proposalReview.start.mock.calls[0]!
    expect(derived.changes.map((change: { kind: string }) => change.kind)).toEqual(['modified'])
    expect(original).toEqual(schema.snapshot().draft?.schemaNodes)
    expect(draftVersion).toBe(schema.snapshot().draftVersion)
    expect(base).toBe(R1)
    expect(workflowId).toBe(reopened.workflowId)
    expect(onReopened).toHaveBeenCalledExactlyOnceWith(derived)
    expect(messages).toEqual(['Reopened the proposal for “Instruction 1”.'])
  })

  it.each(['proposal', 'generation'])('never restores an older %s after the newer proposal is dismissed', async kind => {
    const current = proposal(1, 'SUCCEEDED')
    const older = kind === 'generation' ? generation : proposal
    const { listings } = stubFetch([
      [current, older(2, 'RUNNING')], [current, older(2, 'SUCCEEDED')],
    ])
    const { schema, appends } = durableSchema(revision(1, 'title'))
    const { hook, proposalReview } = renderRecovery(schema)
    await tick(0)
    expect(proposalReview.start).toHaveBeenCalledTimes(1)
    expect(hook.result.current.running).toEqual([older(2, 'RUNNING')])
    hook.rerender({ busy: true })
    await tick(2_000)
    expect(hook.result.current.running).toEqual([])
    hook.rerender({ busy: false })
    await tick(10_000)
    expect(listings()).toBe(2)
    expect(proposalReview.start).toHaveBeenCalledTimes(1)
    expect(appends).toEqual([])
  })

  it('keeps the original order when the recovered choice was deferred but the earlier request is still live', async () => {
    const newest = proposal(1, 'SUCCEEDED')
    const older = generation(2, 'RUNNING')
    // Returning to idle rechecks the deferred result before the next timed poll.
    stubFetch([[newest, older], [newest, older], [newest, generation(2, 'SUCCEEDED')]])
    const { schema, appends } = durableSchema(revision(1, 'title'))
    const { hook, proposalReview } = renderRecovery(schema, { busy: true })
    await tick(0)
    expect(proposalReview.start).not.toHaveBeenCalled()
    hook.rerender({ busy: false })
    await tick(0)
    expect(proposalReview.start).toHaveBeenCalledTimes(1)
    expect(hook.result.current.running).toEqual([older])
    await tick(2_000)
    expect(appends).toEqual([])
    expect(hook.result.current.running).toEqual([])
  })

  it.each(['absent', 'running', 'finished'])('remembers a live proposal even when it was %s at the last poll', async state => {
    const current = proposal(1, 'SUCCEEDED')
    const older = proposal(2, 'RUNNING')
    const second = state === 'finished' ? [current] : state === 'running' ? [proposal(1, 'RUNNING')] : []
    stubFetch([[older], [...second, proposal(2, 'SUCCEEDED')]])
    const { schema } = durableSchema(revision(1, 'title'))
    const { hook, proposalReview } = renderRecovery(schema)
    await tick(0)
    hook.rerender({ busy: true })
    await tick(2_000)
    act(() => {
      const shown = schema.markProposal({
        draftVersion: schema.snapshot().draftVersion, schemaRevisionId: R1, workflowId: current.workflowId,
      })
      shown.release()
    })
    hook.rerender({ busy: false })
    await tick(0)
    expect(proposalReview.start).not.toHaveBeenCalled()
  })

  it('does not reopen the proposal already on screen when the first listing is retried', async () => {
    const current = proposal(1, 'SUCCEEDED')
    stubFetch([503, [current, proposal(2, 'SUCCEEDED')]])
    const { schema } = durableSchema(revision(1, 'title'))
    const { hook, proposalReview } = renderRecovery(schema, { busy: true })
    await tick(0)
    act(() => {
      schema.markProposal({ draftVersion: schema.snapshot().draftVersion, schemaRevisionId: R1, workflowId: current.workflowId }).release()
    })
    await tick(2_000)
    hook.rerender({ busy: false })
    await tick(0)
    expect(proposalReview.start).not.toHaveBeenCalled()
  })

  it.each(['finished', 'running'])('protects the local choice when it disappeared before the first successful listing (%s)', async state => {
    const current = proposal(1, 'SUCCEEDED')
    const older = generation(2, 'SUCCEEDED')
    stubFetch([503, [state === 'finished' ? older : generation(2, 'RUNNING')], [older]])
    const { schema, appends } = durableSchema(revision(1, 'title'))
    const { hook } = renderRecovery(schema)
    await tick(0)
    act(() => {
      schema.markProposal({ draftVersion: schema.snapshot().draftVersion, schemaRevisionId: R1, workflowId: current.workflowId }).release()
    })
    await tick(2_000)
    if (state === 'running') expect(hook.result.current.running).toHaveLength(1)
    await tick(2_000)
    expect(hook.result.current.running).toEqual([])
    expect(appends).toEqual([])
  })

  it('reopens a reviewable proposal when the same listing has a newer edit with no changes', async () => {
    const unchanged = proposal(1, 'SUCCEEDED', { response: { status: 'proposed', fields: {}, additions: [], issues: [] } })
    const older = proposal(2, 'SUCCEEDED')
    stubFetch([[unchanged, older]])
    const { proposalReview } = renderRecovery(durableSchema(revision(1, 'title')).schema)
    await tick(0)
    expect(proposalReview.start.mock.calls.map(args => args[4])).toEqual([older.workflowId])
  })

  it('a regeneration requested in this tab keeps its note even when an older generation finishes later', async () => {
    const initial = revision(1, 'title')
    initial.schemaNodes[0]!.description = 'Original'
    const { schema, appends } = durableSchema(initial)
    const current = generation(1, 'SUCCEEDED')
    stubFetch([[generation(2, 'RUNNING')], [current, generation(2, 'SUCCEEDED')]])
    renderRecovery(schema)
    await tick(0)
    await act(async () => schema.generate(async (_signal, _source, notes) => {
      notes([{ path: ['title'], description: 'Live suggestion' }])
      return { _description: initial.recordDescription, title: 'string' }
    }, { workflowId: current.workflowId }))
    expect(schema.snapshot().noteRewrites[0]?.proposed).toBe('Live suggestion')
    await tick(2_000)
    expect(schema.snapshot().noteRewrites[0]?.proposed).toBe('Live suggestion')
    expect(appends).toEqual([])
  })

  it('a no-change result does not suppress a later completion that has something to review', async () => {
    const unchanged = proposal(1, 'SUCCEEDED', { response: { status: 'proposed', fields: {}, additions: [], issues: [] } })
    stubFetch([[unchanged, proposal(2, 'RUNNING')], [unchanged, proposal(2, 'SUCCEEDED')]])
    const { proposalReview } = renderRecovery(durableSchema(revision(1, 'title')).schema)
    await tick(0)
    expect(proposalReview.start).not.toHaveBeenCalled()
    await tick(2_000)
    expect(proposalReview.start).toHaveBeenCalledTimes(1)
    expect(proposalReview.start.mock.calls[0]?.[4]).toEqual(`edit:${uuid(2)}`)
  })

  it('a later admission can still take over when the first review closes', async () => {
    const previous = proposal(2, 'SUCCEEDED')
    stubFetch([[proposal(1, 'RUNNING'), previous], [proposal(1, 'SUCCEEDED'), previous]])
    const { hook, proposalReview } = renderRecovery(durableSchema(revision(1, 'title')).schema)
    await tick(0)
    hook.rerender({ busy: true })
    await tick(2_000)
    hook.rerender({ busy: false })
    await tick(0)
    expect(proposalReview.start.mock.calls.map(args => args[4])).toEqual([previous.workflowId, `edit:${uuid(1)}`])
  })

  it('a late generation cannot replace the rewrite already offered on the same base', async () => {
    const initial = revision(1, 'title')
    initial.schemaNodes[0]!.description = 'Original'
    const newest = generation(1, 'SUCCEEDED', {
      template: { _description: initial.recordDescription, title: 'string' },
      fieldDescriptions: [{ path: ['title'], description: 'Latest suggestion' }],
    })
    stubFetch([[newest, generation(2, 'RUNNING')], [newest, generation(2, 'SUCCEEDED')]])
    const { schema, appends } = durableSchema(initial)
    renderRecovery(schema)
    await tick(0)
    expect(schema.snapshot().noteRewrites[0]?.proposed).toBe('Latest suggestion')
    await tick(2_000)
    expect(appends).toEqual([])
    expect(schema.snapshot().noteRewrites[0]?.proposed).toBe('Latest suggestion')
  })

  it('a restored model_key_required failure resends the keys once', async () => {
    const failed = generation(2, 'FAILED', { failure: KEY_MISSING })
    stubFetch([[generation(1, 'RUNNING'), failed], [generation(1, 'RUNNING'), failed], [generation(1, 'FAILED', { failure: KEY_MISSING }), failed]])
    renderRecovery(durableSchema().schema)

    await tick(0)
    expect(requestModelKeyResend).toHaveBeenCalledTimes(1)
    await tick(2_000)
    expect(requestModelKeyResend).toHaveBeenCalledTimes(1)
    await tick(2_000)
    expect(requestModelKeyResend).toHaveBeenCalledTimes(2)
    await tick(10_000)
    expect(requestModelKeyResend).toHaveBeenCalledTimes(2)
  })

  it('operations this tab starts after load are left to the live path', async () => {
    const watched = generation(2, 'RUNNING')
    const later = generation(1, 'RUNNING')
    stubFetch([[watched], [later, watched], [generation(1, 'SUCCEEDED'), generation(2, 'SUCCEEDED')]])
    const { schema, appends } = durableSchema()
    const { hook } = renderRecovery(schema)

    await tick(0)
    await tick(2_000)
    expect(hook.result.current.running).toEqual([watched])
    await tick(2_000)
    expect(appends).toEqual([1])
    expect(hook.result.current.running).toEqual([])
    const stub = stubFetch([[later]])
    await tick(10_000)
    expect(stub.listings()).toBe(0)
  })

  it('a failed first listing is retried with backoff, and a gone scope ends recovery', async () => {
    stubFetch([503, 503, [generation(1, 'SUCCEEDED')]])
    const retried = durableSchema()
    const first = renderRecovery(retried.schema)
    await tick(0)
    await tick(2_000)
    await tick(4_000)
    expect(retried.appends).toEqual([1])
    first.hook.unmount()

    const gone = stubFetch([404])
    renderRecovery(durableSchema().schema)
    await tick(60_000)
    expect(gone.listings()).toBe(1)
  })

  it('a watched operation the listing no longer returns is dropped and polling ends', async () => {
    const stub = stubFetch([[generation(1, 'RUNNING')], []])
    const { hook } = renderRecovery(durableSchema().schema)
    await tick(0)
    await tick(2_000)
    expect(hook.result.current.running).toEqual([])
    await tick(10_000)
    expect(stub.listings()).toBe(2)
  })

  it('rechecks a deferred result if its PDF or conversation disappeared while the editor was busy', async () => {
    const { listings } = stubFetch([[generation(1, 'SUCCEEDED')], [proposal(2, 'SUCCEEDED')]])
    const { schema, appends } = durableSchema(revision(1, 'title'))
    const { hook, proposalReview } = renderRecovery(schema, { busy: true })
    await tick(0)
    hook.rerender({ busy: false })
    await tick(0)
    expect(listings()).toBe(2)
    expect(appends).toEqual([])
    expect(proposalReview.start).not.toHaveBeenCalled()
  })

  it('ignores a listing from before Clear even when the transport cannot be interrupted', async () => {
    const pending = Promise.withResolvers<ModelOperation[]>()
    const done = Promise.withResolvers<void>()
    const { schema, appends } = durableSchema()
    const list = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue([])
    const transport = { list, remove: vi.fn() }
    const hook = renderHook(() => useModelOperationRecovery({
      schema, proposalReview: reviewFake(), busy: false, appendMessage: vi.fn(), transport,
    }))
    await tick(0)
    expect(list).toHaveBeenCalledOnce()
    const clearing = hook.result.current.whileClearing(() => done.promise)
    pending.resolve([generation(1, 'SUCCEEDED')])
    await tick(0)
    expect(appends).toEqual([])
    await act(async () => { done.resolve(); await clearing })
    await tick(0)
    expect(list).toHaveBeenCalledTimes(2)
    expect(appends).toEqual([])
  })

  it.each(['failed Clear', 'new PDF'])('keeps the dismissal of a newer proposal across a fresh listing after %s', async why => {
    const { schema, appends } = durableSchema(revision(1, 'title'))
    const proposalReview = reviewFake()
    const older = generation(2, 'SUCCEEDED')
    const list = vi.fn().mockResolvedValueOnce([proposal(1, 'SUCCEEDED'), older]).mockResolvedValue([older])
    const a = { list, remove: vi.fn() }
    const b = { list, remove: vi.fn() }
    const hook = renderHook(({ transport }) => useModelOperationRecovery({
      schema, proposalReview, busy: false, appendMessage: vi.fn(), transport,
    }), { initialProps: { transport: a } })
    await tick(0)
    expect(proposalReview.start).toHaveBeenCalledOnce()
    proposalReview.discard()
    if (why === 'failed Clear') {
      await act(async () => {
        await expect(hook.result.current.whileClearing(async () => { throw new Error('busy') })).rejects.toThrow('busy')
      })
    } else hook.rerender({ transport: b })
    await tick(1)
    expect(list).toHaveBeenCalledTimes(2)
    expect(appends).toEqual([])
    expect(schema.snapshot().draft?.schemaNodes[0]?.name).toBe('title')
  })

  it.each(['failed Clear', 'new PDF', 'successful Clear'])('still reopens a newer request after %s', async why => {
    const { schema, appends } = durableSchema(revision(1, 'title'))
    const proposalReview = reviewFake()
    const older = generation(3, 'SUCCEEDED')
    const offered = proposal(2, 'SUCCEEDED')
    const latest = proposal(1, 'RUNNING')
    const cleared = why === 'successful Clear'
    const list = vi.fn().mockResolvedValueOnce(why === 'new PDF' ? [latest, offered, older] : [offered, older])
    if (cleared) list.mockRejectedValueOnce(new Error('offline'))
    list.mockResolvedValueOnce(cleared ? [latest] : [latest, older])
      .mockResolvedValue(cleared ? [proposal(1, 'SUCCEEDED')] : [proposal(1, 'SUCCEEDED'), older])
    const a = { list, remove: vi.fn() }
    const b = { list, remove: vi.fn() }
    const hook = renderHook(({ transport }) => useModelOperationRecovery({
      schema, proposalReview, busy: false, appendMessage: vi.fn(), transport,
    }), { initialProps: { transport: a } })
    await tick(0)
    expect(proposalReview.start.mock.calls.map(args => args[4])).toEqual([offered.workflowId])
    act(() => {
      schema.markProposal({ draftVersion: schema.snapshot().draftVersion, schemaRevisionId: R1, workflowId: offered.workflowId }).release()
    })
    if (why === 'new PDF') hook.rerender({ transport: b })
    else await act(async () => {
      if (cleared) await hook.result.current.whileClearing(async () => {})
      else await expect(hook.result.current.whileClearing(async () => { throw new Error('busy') })).rejects.toThrow('busy')
    })
    await tick(cleared ? 2_000 : 0)
    expect(hook.result.current.running).toEqual([latest])
    await tick(2_000)
    expect(appends).toEqual([])
    expect(proposalReview.start.mock.calls.map(args => args[4])).toEqual([offered.workflowId, latest.workflowId])
  })

  it('does not trust an empty listing to order a later local dismissal against another tab', async () => {
    const current = proposal(1, 'SUCCEEDED')
    const older = generation(2, 'RUNNING')
    stubFetch([[], [older], [generation(2, 'SUCCEEDED')]])
    const { schema, appends } = durableSchema(revision(1, 'title'))
    const { hook } = renderRecovery(schema)
    await tick(0)
    act(() => {
      schema.markProposal({ draftVersion: schema.snapshot().draftVersion, schemaRevisionId: R1, workflowId: current.workflowId }).release()
    })
    await act(async () => {
      await expect(hook.result.current.whileClearing(async () => { throw new Error('busy') })).rejects.toThrow('busy')
    })
    await tick(0)
    expect(hook.result.current.running).toEqual([older])
    await tick(2_000)
    expect(appends).toEqual([])
    expect(schema.snapshot().draft?.schemaNodes[0]?.name).toBe('title')
  })

  it.each(['absent', 'stopped', 'finished'])('keeps newer work when an older generation beyond the first 20 appears (%s)', async state => {
    const latest = proposal(1, 'RUNNING')
    const current = proposal(2, 'SUCCEEDED')
    const older = generation(21, 'SUCCEEDED')
    const { schema, appends } = durableSchema(revision(1, 'title'))
    const proposalReview = reviewFake()
    const first = [latest, current, ...Array.from({ length: 18 }, (_, i) => proposal(3 + i, 'SUCCEEDED'))]
    const a = { list: vi.fn().mockResolvedValue(first), remove: vi.fn() }
    const active = state === 'absent' ? [latest] : [proposal(0, 'RUNNING'), latest]
    const finished = state === 'finished' ? [proposal(0, 'SUCCEEDED')] : []
    const b = {
      list: vi.fn().mockResolvedValueOnce([...active, older]).mockResolvedValue([...finished, proposal(1, 'SUCCEEDED'), older]),
      remove: vi.fn(),
    }
    const hook = renderHook(({ transport }) => useModelOperationRecovery({
      schema, proposalReview, busy: false, appendMessage: vi.fn(), transport,
    }), { initialProps: { transport: a } })
    await tick(0)
    expect(proposalReview.start.mock.calls.map(args => args[4])).toEqual([current.workflowId])
    act(() => {
      schema.markProposal({ draftVersion: schema.snapshot().draftVersion, schemaRevisionId: R1, workflowId: current.workflowId }).release()
    })
    hook.rerender({ transport: b })
    await tick(0)
    expect(hook.result.current.running).toEqual(active)
    await tick(2_000)
    expect(appends).toEqual([])
    expect(proposalReview.start.mock.calls.map(args => args[4])).toEqual([current.workflowId, (finished[0] ?? latest).workflowId])
  })

  it('protects the save of a recovered generation even if the Clear dialog was already open', async () => {
    stubFetch([[generation(1, 'SUCCEEDED')]])
    const save = Promise.withResolvers<void>()
    const { schema, appends } = durableSchema(revision(1, 'title'), save.promise)
    const { hook } = renderRecovery(schema)
    await tick(1)
    expect(appends).toEqual([1])
    const clear = vi.fn(async () => {})
    await expect(hook.result.current.whileClearing(clear)).rejects.toThrow('Wait')
    expect(clear).not.toHaveBeenCalled()
    await act(async () => { save.resolve() })
    await tick(0)
    expect(schema.snapshot().draft?.schemaNodes[0]?.name).toBe('restored')
    await act(async () => { await hook.result.current.whileClearing(clear) })
    expect(clear).toHaveBeenCalledOnce()
  })

  it('resumes recovery after a failed clear', async () => {
    const { schema } = durableSchema(revision(1, 'title'))
    const { listings } = stubFetch([[], [proposal(1, 'SUCCEEDED')]])
    const { hook, proposalReview } = renderRecovery(schema)
    await tick(0)
    await act(async () => {
      await expect(hook.result.current.whileClearing(async () => { throw new Error('unavailable') })).rejects.toThrow('unavailable')
    })
    await tick(0)
    expect(listings()).toBe(2)
    expect(proposalReview.start).toHaveBeenCalledOnce()
  })

  it('a generation that finishes while the panel is busy is restored once the panel is idle', async () => {
    stubFetch([[generation(1, 'RUNNING')], [generation(1, 'SUCCEEDED')]])
    const { schema, appends } = durableSchema()
    const { hook } = renderRecovery(schema, { busy: true })
    await tick(0)
    await tick(2_000)
    expect(appends).toEqual([])
    await tick(10_000)

    hook.rerender({ busy: false })
    await tick(0)

    expect(appends).toEqual([1])
    expect(schema.snapshot().draft?.recordDescription).toBe('One restored record.')
  })

  it.each(['field', 'preview'])('defers a rewrite across polls until the %s closes and never reopens a dismissal', async kind => {
    const initial = revision(1, 'title')
    initial.schemaNodes[0]!.description = 'Original'
    const candidate = generation(1, 'SUCCEEDED', {
      template: { _description: initial.recordDescription, title: 'string' },
      fieldDescriptions: [{ path: ['title'], description: 'Rewrite' }],
    })
    const running = generation(2, 'RUNNING')
    const { listings } = stubFetch([[candidate, running], [candidate, running], [candidate, generation(2, 'FAILED')]])
    const { schema, appends } = durableSchema(initial)
    if (kind === 'field') schema.beginInput('field', 'Original', () => initial)
    else await schema.previewHistoricalRevision('older')
    renderRecovery(schema)
    await tick(2_000)
    expect(listings()).toBe(2)
    expect(schema.snapshot().noteRewrites).toEqual([])

    act(() => {
      if (kind === 'field') schema.inputHandle()!.cancel()
      else schema.closeHistoricalPreview()
    })
    await tick(0)
    const [rewrite] = schema.snapshot().noteRewrites
    expect(rewrite?.proposed).toBe('Rewrite')
    act(() => schema.resolveNoteRewrite(rewrite!, 'discard'))
    await act(async () => { await schema.previewHistoricalRevision('older') })
    act(() => schema.closeHistoricalPreview())
    await tick(4_000)
    expect(listings()).toBe(3)
    expect(schema.snapshot().noteRewrites).toEqual([])
    expect(appends).toEqual([])
  })

  it('drops deferred work if a manual save advanced the base before the editor closed', async () => {
    const initial = revision(1, 'title')
    const { schema, appends } = durableSchema(initial)
    const edit = schema.beginInput('field', 'Manual', description => ({
      recordDescription: initial.recordDescription, schemaNodes: [{ ...initial.schemaNodes[0]!, description }],
    }))
    stubFetch([[generation(1, 'SUCCEEDED')]])
    renderRecovery(schema)
    await tick(0)
    act(() => { expect(edit.save()).toBe(true) })
    await tick(0)
    expect(appends).toEqual([1])
    expect(schema.snapshot().extractableSchemaRevisionId).toBe(R2)
    expect(schema.snapshot().draft?.recordDescription).toBe(initial.recordDescription)
  })

  it('retires a recovered rewrite only after explicit rejection on an unchanged base', async () => {
    const initial = revision(1, 'title')
    initial.schemaNodes[0]!.description = 'Original'
    const candidate = generation(1, 'SUCCEEDED', {
      template: { _description: initial.recordDescription, title: 'string' },
      fieldDescriptions: [{ path: ['title'], description: 'Rewrite' }],
    })
    const { requests } = stubFetch([[candidate]])
    const { schema, appends } = durableSchema(initial)
    renderRecovery(schema)
    await tick(0)
    expect(appends).toEqual([])
    expect(requests).toHaveLength(1)
    const [rewrite] = schema.snapshot().noteRewrites
    expect(rewrite?.proposed).toBe('Rewrite')
    act(() => schema.resolveNoteRewrite(rewrite!, 'discard'))
    await tick(0)
    expect(schema.snapshot().noteRewrites).toEqual([])
    expect(requests.at(-1)).toBe(`DELETE /api/model-operations/${encodeURIComponent(candidate.workflowId)}?discardNoteRewritesFor=${R1}`)
  })

  it('a Stop whose cancel fails says so and keeps the row', async () => {
    const running = generation(1, 'RUNNING')
    stubFetch([[running]], 503)
    const { hook, messages } = renderRecovery(durableSchema().schema)
    await tick(0)

    act(() => hook.result.current.stop(running.workflowId))
    await tick(0)

    expect(messages).toEqual(['The request could not be stopped. It may still be running.'])
    expect(hook.result.current.running).toEqual([running])
  })

  it('a durable editor before its first revision recovers project operations without a schema identity', async () => {
    const running = generation(1, 'RUNNING', { baseSchemaRevisionId: null })
    const stub = stubFetch([[running]])
    const { hook } = renderRecovery(durableSchema(null).schema)
    await tick(0)
    expect(stub.requests[0]).toBe('GET /api/model-operations?projectContextId=51000000-0000-4000-8000-000000000001')
    expect(hook.result.current.running).toEqual([running])
  })

  it('stop cancels the operation on the server', async () => {
    const stub = stubFetch([[generation(1, 'RUNNING')]])
    const { hook } = renderRecovery(durableSchema().schema)
    await tick(0)
    act(() => hook.result.current.stop(`suggestion:${uuid(1)}`))
    await tick(0)
    expect(stub.requests).toContain(`DELETE /api/model-operations/${encodeURIComponent(`suggestion:${uuid(1)}`)}?stopOnly=1`)
  })
})
