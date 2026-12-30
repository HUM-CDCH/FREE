// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AcknowledgedSchemaRevision } from './schemaSaveCoordinator'
import type { SourceCoverage } from '../shared/schemaSuggestionSource.contract'
import { useDurableCurrentSchemaRevision } from './useCurrentSchemaRevision'
import {
  captureSessionRecovery,
  clearSessionRecovery,
  setSessionRecoveryAccount,
} from './auth/sessionRecovery'
import * as revisions from './schemaRevisions'

vi.mock('./schemaRevisions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./schemaRevisions')>()
  return {
    ...actual,
    appendSchemaRevision: vi.fn(),
    getSchemaRevision: vi.fn(),
    initializeSchemaRevision: vi.fn(),
    listSchemaRevisions: vi.fn(async () => []),
    fetchCurrentSchemaHead: vi.fn(async () => null),
  }
})

const ACCOUNT_ID = '99999999-9999-4999-8999-999999999999'
const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const SCHEMA_ID = '22222222-2222-4222-8222-222222222222'

function revision(
  revisionNumber: number,
  recordDescription = `Server revision ${revisionNumber}.`,
): AcknowledgedSchemaRevision {
  return {
    extractionSchemaId: SCHEMA_ID,
    schemaRevisionId: `33333333-3333-4333-8333-${String(revisionNumber).padStart(12, '0')}`,
    revisionNumber,
    recordDescription,
    recordScope: 'document',
    schemaNodes: [{ id: 'title', name: 'title', type: 'string' }],
  }
}

function scope(initial: (AcknowledgedSchemaRevision & { sourceCoverage?: SourceCoverage | null }) | null) {
  return {
    projectContextId: PROJECT_ID,
    extractionSchema: initial,
    sourceRepresentationId: '44444444-4444-4444-8444-444444444444',
    debounceMs: 60_000,
  }
}

beforeEach(() => {
  cleanup()
  clearSessionRecovery()
  sessionStorage.clear()
  setSessionRecoveryAccount(ACCOUNT_ID)
  vi.mocked(revisions.initializeSchemaRevision).mockReset()
  vi.mocked(revisions.appendSchemaRevision).mockReset()
  vi.mocked(revisions.listSchemaRevisions).mockClear()
  vi.mocked(revisions.fetchCurrentSchemaHead).mockReset()
  vi.mocked(revisions.fetchCurrentSchemaHead).mockResolvedValue(null)
})

describe('durable template authentication recovery', () => {
  it('restores an unsaved draft against the same acknowledged revision', () => {
    const initial = revision(1)
    const first = renderHook(() => useDurableCurrentSchemaRevision(scope(initial)))
    act(() =>
      first.result.current.replaceDraft(
        {
          recordDescription: 'Unsaved researcher draft.',
          schemaNodes: [{ id: 'year', name: 'year', type: 'integer' }],
        },
        'Edit',
      ),
    )
    expect(first.result.current.snapshot().save?.status).toBe('dirty')
    act(() => captureSessionRecovery())
    first.unmount()

    setSessionRecoveryAccount(ACCOUNT_ID)
    const restored = renderHook(() =>
      useDurableCurrentSchemaRevision(scope(initial)),
    )
    expect(restored.result.current.snapshot().draft).toEqual({
      recordDescription: 'Unsaved researcher draft.',
      schemaNodes: [{ id: 'year', name: 'year', type: 'integer' }],
    })
    expect(restored.result.current.snapshot().save?.status).toBe('dirty')
    expect(sessionStorage.getItem('free.auth.recovery.v1')).toBeNull()
  })

  it('restores a draft captured after a new template receives its UUID', async () => {
    const acknowledged = revision(1, 'Initial template.')
    vi.mocked(revisions.initializeSchemaRevision).mockResolvedValue(
      acknowledged as never,
    )
    const first = renderHook(() =>
      useDurableCurrentSchemaRevision(scope(null)),
    )
    await act(() =>
      first.result.current.generate(async () => ({
        _description: 'Initial template.',
        title: 'string',
      })),
    )
    act(() =>
      first.result.current.replaceDraft(
        {
          recordDescription: 'Unsaved post-initialization draft.',
          schemaNodes: [{ id: 'year', name: 'year', type: 'integer' }],
        },
        'Edit',
      ),
    )
    expect(first.result.current.snapshot().save).toMatchObject({
      status: 'dirty',
      acknowledged: {
        extractionSchemaId: SCHEMA_ID,
        revisionNumber: 1,
      },
    })
    act(() => captureSessionRecovery())
    expect(
      JSON.parse(sessionStorage.getItem('free.auth.recovery.v1')!),
    ).toMatchObject({
      entries: [{
        kind: 'schema-draft',
        resourceId: `${PROJECT_ID}/new/44444444-4444-4444-8444-444444444444`,
        value: {
          extractionSchemaId: SCHEMA_ID,
          acknowledgedRevisionNumber: 1,
        },
      }],
    })
    first.unmount()

    setSessionRecoveryAccount(ACCOUNT_ID)
    const restored = renderHook(() =>
      useDurableCurrentSchemaRevision(scope(acknowledged)),
    )

    expect(restored.result.current.snapshot().draft?.recordDescription).toBe(
      'Unsaved post-initialization draft.',
    )
    expect(restored.result.current.snapshot().save?.status).toBe('dirty')
    expect(sessionStorage.getItem('free.auth.recovery.v1')).toBeNull()
  })

  it('keeps a newer server acknowledgement authoritative', () => {
    const first = renderHook(() =>
      useDurableCurrentSchemaRevision(scope(revision(1))),
    )
    act(() =>
      first.result.current.replaceDraft(
        {
          recordDescription: 'Stale local draft.',
          schemaNodes: [{ id: 'year', name: 'year', type: 'integer' }],
        },
        'Edit',
      ),
    )
    act(() => captureSessionRecovery())
    first.unmount()

    setSessionRecoveryAccount(ACCOUNT_ID)
    const current = revision(2, 'Newer server revision.')
    const reopened = renderHook(() =>
      useDurableCurrentSchemaRevision(scope(current)),
    )
    expect(reopened.result.current.snapshot().draft?.recordDescription).toBe(
      'Newer server revision.',
    )
    expect(reopened.result.current.snapshot().save?.status).toBe('saved')
    expect(sessionStorage.getItem('free.auth.recovery.v1')).toBeNull()
  })
})

describe('durable template record scope across reloads and navigation', () => {
  const DRAFT = {
    recordDescription: 'Unsaved researcher draft.',
    schemaNodes: [{ id: 'year', name: 'year', type: 'integer' as const }],
  }
  const appended = (expected: number, definition: typeof DRAFT, recordScope?: 'document' | 'records') => ({
    ...revision(expected + 1, definition.recordDescription),
    schemaNodes: definition.schemaNodes,
    recordScope: recordScope ?? ('document' as const),
    origin: 'researcher-edit' as const,
    stabilisedAt: null,
    createdAt: '2026-08-01T12:00:00.000Z',
  })

  it('reads the saved scope back from the acknowledged revision after a reload', async () => {
    vi.mocked(revisions.appendSchemaRevision).mockImplementation(
      async (_project, _schema, expected, definition, _coverage, _signal, recordScope) =>
        appended(expected, definition as typeof DRAFT, recordScope),
    )
    const first = renderHook(() => useDurableCurrentSchemaRevision(scope(revision(1))))
    act(() => first.result.current.setRecordScope('records'))
    await act(async () => {
      await first.result.current.flush()
    })
    const acknowledged = first.result.current.snapshot().save!.acknowledged
    expect(acknowledged).toMatchObject({ revisionNumber: 2, recordScope: 'records' })
    first.unmount()

    // A reload opens the Current Schema Revision the server acknowledged.
    const reloaded = renderHook(() => useDurableCurrentSchemaRevision(scope(acknowledged)))
    expect(reloaded.result.current.snapshot()).toMatchObject({
      recordScope: 'records',
      save: { status: 'saved', recordScope: 'records' },
    })
    expect(revisions.appendSchemaRevision).toHaveBeenCalledTimes(1)
  })

  it('starts a debounced edit\'s save when the workspace unmounts instead of dropping it', async () => {
    vi.mocked(revisions.appendSchemaRevision).mockImplementation(
      async (_project, _schema, expected, definition, _coverage, _signal, recordScope) =>
        appended(expected, definition as typeof DRAFT, recordScope),
    )
    const first = renderHook(() => useDurableCurrentSchemaRevision(scope(revision(1))))
    act(() => first.result.current.replaceDraft(DRAFT, 'Edit'))
    expect(revisions.appendSchemaRevision).not.toHaveBeenCalled()

    first.unmount()
    await act(async () => {})

    expect(revisions.appendSchemaRevision).toHaveBeenCalledExactlyOnceWith(
      PROJECT_ID, SCHEMA_ID, 1, DRAFT, undefined, undefined, undefined,
    )
  })

  it('recovers an unsaved scope choice with its draft and saves both in one revision', async () => {
    // The first tab's save never acknowledges before the session expires.
    vi.mocked(revisions.appendSchemaRevision).mockImplementationOnce(() => new Promise(() => {}))
    const initial = revision(1)
    const first = renderHook(() => useDurableCurrentSchemaRevision(scope(initial)))
    act(() => first.result.current.replaceDraft(DRAFT, 'Edit'))
    act(() => first.result.current.setRecordScope('records'))
    expect(first.result.current.snapshot().save?.status).toBe('saving')
    act(() => captureSessionRecovery())
    expect(JSON.parse(sessionStorage.getItem('free.auth.recovery.v1')!)).toMatchObject({
      entries: [{ kind: 'schema-draft', value: { acknowledgedRevisionNumber: 1, draft: DRAFT, recordScope: 'records' } }],
    })
    first.unmount()

    vi.mocked(revisions.appendSchemaRevision).mockReset()
    vi.mocked(revisions.appendSchemaRevision).mockImplementation(
      async (_project, _schema, expected, definition, _coverage, _signal, recordScope) =>
        appended(expected, definition as typeof DRAFT, recordScope),
    )
    setSessionRecoveryAccount(ACCOUNT_ID)
    const restored = renderHook(() => useDurableCurrentSchemaRevision(scope(initial)))
    expect(restored.result.current.snapshot()).toMatchObject({ draft: DRAFT, recordScope: 'records' })
    await act(async () => {
      await restored.result.current.flush()
    })

    expect(revisions.appendSchemaRevision).toHaveBeenCalledExactlyOnceWith(
      PROJECT_ID, SCHEMA_ID, 1, DRAFT, undefined, undefined, 'records',
    )
    expect(restored.result.current.snapshot().save).toMatchObject({
      status: 'saved',
      acknowledged: { revisionNumber: 2, recordScope: 'records' },
    })
  })
})

describe('durable template source declaration', () => {
  const EXCERPTED = { complete: false as const, sourceCharacters: 50_040, omitted: [{ page: 1, start: 23_000, end: 27_040 }] }
  const saved = (revisionNumber: number, recordDescription: string) => ({
    ...revision(revisionNumber, recordDescription),
    origin: 'researcher-edit' as const,
    stabilisedAt: null,
    createdAt: '2026-08-01T12:00:00.000Z',
  })

  it('opens a reopened revision with the declaration it was saved with', () => {
    const { result } = renderHook(() =>
      useDurableCurrentSchemaRevision(scope({ ...revision(3), sourceCoverage: EXCERPTED })),
    )
    expect(result.current.snapshot().sourceCoverage).toEqual(EXCERPTED)
  })

  it('saves a generation with its declaration, onto an existing template or as its first revision', async () => {
    vi.mocked(revisions.appendSchemaRevision).mockImplementation(async (_project, _schema, expected, definition) =>
      saved(expected + 1, definition.recordDescription))
    vi.mocked(revisions.initializeSchemaRevision).mockImplementation(async (_project, definition) =>
      saved(1, definition.recordDescription))
    const generate = async (initial: AcknowledgedSchemaRevision | null) => {
      const { result } = renderHook(() => useDurableCurrentSchemaRevision(scope(initial)))
      await act(() => result.current.generate(async (_signal, declareSourceCoverage) => {
        declareSourceCoverage(EXCERPTED)
        return { _description: 'Generated.', place: 'string' }
      }))
    }

    await generate(revision(3))
    await generate(null)

    expect(vi.mocked(revisions.appendSchemaRevision).mock.calls.map((call) => call.slice(2, 3).concat(call.slice(4, 5))))
      .toEqual([[3, EXCERPTED]])
    expect(vi.mocked(revisions.initializeSchemaRevision).mock.calls.map((call) => call[2])).toEqual([EXCERPTED])
  })
})

it('keeps the incomplete-source warning while recovering, saving and reopening an unsaved description edit', async () => {
  const sourceCoverage: SourceCoverage = { complete: false, sourceCharacters: 100, omitted: [{ page: 1, start: 20, end: 40 }] }
  const initial = { ...revision(1), sourceCoverage }
  const saved = { ...revision(2, 'Recovered description.'), sourceCoverage }
  vi.mocked(revisions.appendSchemaRevision).mockResolvedValue(saved as never)
  const first = renderHook(() => useDurableCurrentSchemaRevision(scope(initial)))
  act(() => {
    const base = first.result.current.snapshot().draft!
    first.result.current.beginInput('description', 'Recovered description.', recordDescription => ({ ...base, recordDescription })).save()
    captureSessionRecovery()
  })
  first.unmount()
  setSessionRecoveryAccount(ACCOUNT_ID)
  const recovered = renderHook(() => useDurableCurrentSchemaRevision(scope(initial)))
  expect(recovered.result.current.snapshot().sourceCoverage).toEqual(sourceCoverage)
  expect(recovered.result.current.snapshot().draft?.recordDescription).toBe('Recovered description.')
  await act(() => recovered.result.current.flush())
  expect(recovered.result.current.snapshot().sourceCoverage).toEqual(sourceCoverage)
  // An ordinary edit inherits provenance, so the append does not send a clearing declaration.
  for (const call of vi.mocked(revisions.appendSchemaRevision).mock.calls) expect(call[4]).toBeUndefined()
  recovered.unmount()
  const reopened = renderHook(() => useDurableCurrentSchemaRevision(scope(saved)))
  expect(reopened.result.current.snapshot().sourceCoverage).toEqual(sourceCoverage)
  reopened.unmount()
})

describe('Issue #491 disposal barrier, prop sync, and focus hub integration', () => {
  const BARRIER_PROJECT_ID = '11111111-1111-4111-8111-111111111199'

  it('awaitPendingSchemaWrites waits across the unmount microtask disposal barrier', async () => {
    const writeGate = Promise.withResolvers<AcknowledgedSchemaRevision>()
    vi.mocked(revisions.appendSchemaRevision).mockImplementationOnce(
      () => revisions.trackSchemaWrite(BARRIER_PROJECT_ID, writeGate.promise) as never,
    )

    const { result, unmount } = renderHook(() =>
      useDurableCurrentSchemaRevision({
        ...scope(revision(1)),
        projectContextId: BARRIER_PROJECT_ID,
      }),
    )
    act(() =>
      result.current.replaceDraft(
        {
          recordDescription: 'Pending unmount edit.',
          schemaNodes: [{ id: 'year', name: 'year', type: 'integer' }],
        },
        'Edit',
      ),
    )

    unmount()
    let readDone = false
    const readWait = revisions.awaitPendingSchemaWrites(BARRIER_PROJECT_ID).then(() => {
      readDone = true
    })

    // Microtask runs dispose -> appendSchemaRevision -> tracked write; read still waits for writeGate.
    await act(async () => {})
    expect(revisions.appendSchemaRevision).toHaveBeenCalledTimes(1)
    expect(readDone).toBe(false)

    writeGate.resolve(revision(2, 'Pending unmount edit.'))
    await readWait
    expect(readDone).toBe(true)
  })

  it('cancels pending disposal on StrictMode-style synchronous remount without starting saves', async () => {
    const initial = revision(1)
    const { StrictMode } = await import('react')
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <StrictMode>{children}</StrictMode>
    )
    const hook = renderHook(
      () =>
        useDurableCurrentSchemaRevision({
          ...scope(initial),
          projectContextId: BARRIER_PROJECT_ID,
        }),
      { wrapper },
    )
    expect(revisions.appendSchemaRevision).not.toHaveBeenCalled()
    await expect(
      revisions.awaitPendingSchemaWrites(BARRIER_PROJECT_ID),
    ).resolves.toBeUndefined()

    // After StrictMode remount, a real edit and real unmount still flush through the write barrier.
    const deferred = Promise.withResolvers<AcknowledgedSchemaRevision>()
    vi.mocked(revisions.appendSchemaRevision).mockImplementationOnce(
      () => revisions.trackSchemaWrite(BARRIER_PROJECT_ID, deferred.promise) as never,
    )
    act(() => {
      hook.result.current.replaceDraft(
        {
          recordDescription: 'Edited after StrictMode remount.',
          schemaNodes: [{ id: 'year', name: 'year', type: 'integer' }],
        },
        'Edit',
      )
    })
    hook.unmount()
    let barrierDone = false
    const wait = revisions.awaitPendingSchemaWrites(BARRIER_PROJECT_ID).then(() => {
      barrierDone = true
    })
    await act(async () => {})
    expect(revisions.appendSchemaRevision).toHaveBeenCalledTimes(1)
    expect(barrierDone).toBe(false)
    deferred.resolve(revision(2, 'Edited after StrictMode remount.'))
    await wait
    expect(barrierDone).toBe(true)
  })

  it('holds awaitPendingSchemaWrites across unmount during in-flight setRecordScope and chained appendSchemaRevision', async () => {
    const scopeSave = Promise.withResolvers<AcknowledgedSchemaRevision>()
    const editSave = Promise.withResolvers<AcknowledgedSchemaRevision>()
    vi.mocked(revisions.appendSchemaRevision)
      .mockImplementationOnce(
        () => revisions.trackSchemaWrite(BARRIER_PROJECT_ID, scopeSave.promise) as never,
      )
      .mockImplementationOnce(
        () => revisions.trackSchemaWrite(BARRIER_PROJECT_ID, editSave.promise) as never,
      )

    const { result, unmount } = renderHook(() =>
      useDurableCurrentSchemaRevision({
        ...scope(revision(1)),
        projectContextId: BARRIER_PROJECT_ID,
      }),
    )

    act(() => {
      result.current.setRecordScope('records')
      result.current.replaceDraft(
        {
          recordDescription: 'Chained after scope.',
          schemaNodes: [{ id: 'year', name: 'year', type: 'integer' }],
        },
        'Edit',
      )
    })
    expect(revisions.appendSchemaRevision).toHaveBeenCalledTimes(1)

    unmount()
    let readReleased = false
    const readWait = revisions.awaitPendingSchemaWrites(BARRIER_PROJECT_ID).then(() => {
      readReleased = true
    })
    await act(async () => {})
    expect(readReleased).toBe(false)

    scopeSave.resolve({ ...revision(2), recordScope: 'records' })
    await act(async () => {})
    expect(revisions.appendSchemaRevision).toHaveBeenCalledTimes(2)
    expect(readReleased).toBe(false)

    editSave.resolve({ ...revision(3, 'Chained after scope.'), recordScope: 'records' })
    await readWait
    expect(readReleased).toBe(true)
  })

  it.each(['cancel', 'save', 'discard proposal'] as const)('adopts the requested template after %s on the old one', async action => {
    const a = revision(1)
    const b = { ...revision(3, 'Template B.'), extractionSchemaId: '66666666-6666-4666-8666-666666666666' }
    const hook = renderHook((initial: AcknowledgedSchemaRevision) => useDurableCurrentSchemaRevision(scope(initial)),
      { initialProps: a })
    const editor = hook.result.current
    const saved = Promise.withResolvers<AcknowledgedSchemaRevision>()
    vi.mocked(revisions.appendSchemaRevision).mockReturnValue(saved.promise as never)
    const finish = action === 'discard proposal'
      ? editor.markProposal().release
      : (() => {
          const base = editor.snapshot().draft!
          const input = editor.beginInput('description', 'Edited A.', recordDescription => ({ ...base, recordDescription }))
          return () => { if (action === 'save') input.save(); else input.cancel() }
        })()
    hook.rerender(b)
    expect(editor.snapshot().extractionSchemaId).toBe(SCHEMA_ID)
    await act(async () => { finish() })
    if (action === 'save') {
      expect(editor.snapshot().extractionSchemaId).toBe(SCHEMA_ID)
      const pending = editor.flush()
      saved.resolve(revision(2, 'Edited A.'))
      await act(async () => { await pending })
      expect(vi.mocked(revisions.appendSchemaRevision).mock.calls[0]?.[1]).toBe(SCHEMA_ID)
    }
    expect(editor.snapshot()).toMatchObject({
      extractionSchemaId: b.extractionSchemaId, extractableSchemaRevisionId: b.schemaRevisionId,
      draft: { recordDescription: 'Template B.' },
    })
  })

  it('cancels a deferred template switch when the original template is reopened', async () => {
    const a = revision(1)
    const b = { ...revision(3), extractionSchemaId: '66666666-6666-4666-8666-666666666666' }
    const hook = renderHook((initial: AcknowledgedSchemaRevision) => useDurableCurrentSchemaRevision(scope(initial)),
      { initialProps: a })
    const editor = hook.result.current
    const handle = editor.markProposal()
    hook.rerender(b)
    hook.rerender(a)
    await act(async () => handle.release())
    expect(editor.snapshot().extractionSchemaId).toBe(SCHEMA_ID)
  })

  it('reconciles meaningful extractionSchema prop transitions and ignores null -> null re-renders', () => {
    const rev1 = { ...revision(1), name: 'Initial Template' }
    const rev2 = { ...revision(2, 'Updated from reopen.'), name: 'Renamed Template' }
    const hook = renderHook(
      ({ initial }: { initial: (AcknowledgedSchemaRevision & { name?: string | null }) | null }) =>
        useDurableCurrentSchemaRevision({
          projectContextId: PROJECT_ID,
          extractionSchema: initial,
          sourceRepresentationId: '44444444-4444-4444-8444-444444444444',
        }),
      { initialProps: { initial: null as (AcknowledgedSchemaRevision & { name?: string | null }) | null } },
    )

    const initialDraftVersion = hook.result.current.snapshot().draftVersion
    hook.rerender({ initial: null })
    expect(hook.result.current.snapshot().draftVersion).toBe(initialDraftVersion)

    hook.rerender({ initial: rev1 })
    expect(hook.result.current.snapshot()).toMatchObject({
      draft: {
        recordDescription: rev1.recordDescription,
        schemaNodes: rev1.schemaNodes,
      },
      schemaName: 'Initial Template',
      extractableSchemaRevisionId: rev1.schemaRevisionId,
    })

    hook.rerender({ initial: rev2 })
    expect(hook.result.current.snapshot()).toMatchObject({
      draft: {
        recordDescription: rev2.recordDescription,
        schemaNodes: rev2.schemaNodes,
      },
      schemaName: 'Renamed Template',
      extractableSchemaRevisionId: rev2.schemaRevisionId,
    })

    hook.rerender({ initial: null })
    expect(hook.result.current.snapshot()).toMatchObject({
      draft: null,
      schemaName: null,
      extractableSchemaRevisionId: null,
    })
  })

  it('syncs on focus and stabilised mutation events via subscribeProjectSchemaSync', async () => {
    const rev1 = revision(1)
    const rev1Approved = {
      ...rev1,
      origin: 'researcher-edit' as const,
      createdAt: '2026-08-01T12:00:00.000Z',
      stabilisedAt: '2026-08-02T12:00:00.000Z',
    }
    vi.mocked(revisions.fetchCurrentSchemaHead).mockResolvedValue({
      revision: rev1Approved,
      name: 'Synced Template',
    })

    const hook = renderHook(() => useDurableCurrentSchemaRevision(scope(rev1)))
    act(() => {
      revisions.notifySchemaMutation({
        projectContextId: PROJECT_ID,
        kind: 'stabilised',
        schemaRevisionId: rev1.schemaRevisionId,
      })
    })

    await act(async () => {})
    expect(revisions.fetchCurrentSchemaHead).toHaveBeenCalledWith(
      PROJECT_ID,
      SCHEMA_ID,
      expect.any(AbortSignal),
    )
    expect(hook.result.current.snapshot().save?.acknowledged.stabilisedAt).toBe(
      '2026-08-02T12:00:00.000Z',
    )
    expect(hook.result.current.snapshot().schemaName).toBe('Synced Template')
  })

  it('does not call fetchCurrentSchemaHead or wipe draft on own appendSchemaRevision or setRecordScope save', async () => {
    const rev1 = revision(1)
    vi.mocked(revisions.listSchemaRevisions).mockResolvedValue([])
    vi.mocked(revisions.fetchCurrentSchemaHead).mockResolvedValue(null)
    vi.mocked(revisions.appendSchemaRevision).mockImplementation(
      async (_project, _schema, expected, def, _cov, _sig, recordScope) => {
        const saved = {
          ...revision(expected + 1, def.recordDescription),
          origin: 'researcher-edit' as const,
          createdAt: '2026-08-01T12:00:00.000Z',
          stabilisedAt: null,
          schemaNodes: def.schemaNodes,
          recordScope: recordScope ?? 'document',
        }
        // Reproduce real schemaRevisions.ts emitting inside .then() before coordinator resumes.
        revisions.notifySchemaMutation({
          projectContextId: PROJECT_ID,
          kind: 'revision',
          extractionSchemaId: saved.extractionSchemaId,
          schemaRevisionId: saved.schemaRevisionId,
          revision: saved,
        })
        return saved
      },
    )

    const hook = renderHook(() => useDurableCurrentSchemaRevision(scope(rev1)))
    vi.mocked(revisions.listSchemaRevisions).mockClear()
    vi.mocked(revisions.fetchCurrentSchemaHead).mockClear()

    act(() => {
      hook.result.current.setRecordScope('records')
    })
    await act(async () => {
      await hook.result.current.flush()
    })

    expect(revisions.fetchCurrentSchemaHead).not.toHaveBeenCalled()
    expect(
      vi
        .mocked(revisions.listSchemaRevisions)
        .mock.calls.filter(([, , limit]) => limit === 1),
    ).toHaveLength(0)
    expect(hook.result.current.snapshot()).toMatchObject({
      recordScope: 'records',
      extractableSchemaRevisionId: revision(2).schemaRevisionId,
      save: {
        status: 'saved',
        acknowledged: { revisionNumber: 2, recordScope: 'records' },
      },
    })
    expect(hook.result.current.snapshot().draft).not.toBeNull()

    act(() => {
      hook.result.current.replaceDraft(
        {
          recordDescription: 'Updated locally.',
          schemaNodes: [{ id: 'year', name: 'year', type: 'integer' }],
        },
        'Edit',
      )
    })
    await act(async () => {
      await hook.result.current.flush()
    })

    expect(revisions.fetchCurrentSchemaHead).not.toHaveBeenCalled()
    expect(hook.result.current.snapshot().draft?.recordDescription).toBe(
      'Updated locally.',
    )
    expect(hook.result.current.snapshot().save?.acknowledged.revisionNumber).toBe(3)
  })

  it('ignores created and revision sync events belonging to a different extractionSchemaId', async () => {
    const rev1 = revision(1)
    const OTHER_SCHEMA_ID = '22222222-2222-4222-8222-999999999999'
    const otherRev = {
      ...revision(1, 'Other template.'),
      extractionSchemaId: OTHER_SCHEMA_ID,
      schemaRevisionId: '33333333-3333-4333-8333-999999999901',
      origin: 'researcher-edit' as const,
      createdAt: '2026-08-01T12:00:00.000Z',
      stabilisedAt: null,
    }
    const hook = renderHook(() => useDurableCurrentSchemaRevision(scope(rev1)))

    act(() => {
      revisions.notifySchemaMutation({
        projectContextId: PROJECT_ID,
        kind: 'created',
        extractionSchemaId: OTHER_SCHEMA_ID,
        schemaRevisionId: otherRev.schemaRevisionId,
        revision: otherRev,
        name: 'Other Template',
      })
      revisions.notifySchemaMutation({
        projectContextId: PROJECT_ID,
        kind: 'revision',
        extractionSchemaId: OTHER_SCHEMA_ID,
        schemaRevisionId: otherRev.schemaRevisionId,
        revision: otherRev,
      })
    })
    await act(async () => {})

    expect(revisions.fetchCurrentSchemaHead).not.toHaveBeenCalled()
    expect(hook.result.current.snapshot()).toMatchObject({
      extractionSchemaId: SCHEMA_ID,
      extractableSchemaRevisionId: rev1.schemaRevisionId,
      save: { status: 'saved' },
    })
  })

  it('broadcasts reloadFromServer through subscribeProjectSchemaSync without triggering a self-sync loop', async () => {
    const rev1 = revision(1, 'Initial.')
    const rev2: import('../shared/schemaRevision.contract').SchemaRevision = {
      ...revision(2, 'Reloaded.'),
      origin: 'researcher-edit',
      createdAt: '2026-08-01T12:00:00.000Z',
      stabilisedAt: null,
    }
    vi.mocked(revisions.fetchCurrentSchemaHead).mockResolvedValue({
      revision: rev2,
      name: 'Reloaded Template',
    })
    const events: revisions.SchemaSyncEvent[] = []
    const unsubscribe = revisions.subscribeProjectSchemaSync(PROJECT_ID, (event) => {
      events.push(event)
    })

    const hook = renderHook(() => useDurableCurrentSchemaRevision(scope(rev1)))
    try {
      await act(async () => {
        await hook.result.current.reloadFromServer()
      })
      await act(async () => {})

      expect(revisions.fetchCurrentSchemaHead).toHaveBeenCalledTimes(1)
      expect(events).toEqual([
        {
          projectContextId: PROJECT_ID,
          kind: 'revision',
          extractionSchemaId: SCHEMA_ID,
          schemaRevisionId: rev2.schemaRevisionId,
          revision: rev2,
          name: 'Reloaded Template',
        },
      ])
      expect(hook.result.current.snapshot()).toMatchObject({
        extractableSchemaRevisionId: rev2.schemaRevisionId,
        schemaName: 'Reloaded Template',
        save: { status: 'saved' },
      })
    } finally {
      unsubscribe()
    }
  })
})
