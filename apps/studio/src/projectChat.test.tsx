// @vitest-environment jsdom
import { testSchemaPersistence } from './test/schemaPersistence'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SchemaModelContext } from './api'
import type { ChatHistory } from '../shared/schemaChat.contract'
import type { ProjectChatEntry } from '../shared/projectChat.contract'
import { createSchemaEditorController } from './currentSchemaRevision'
import { boundedHistory, useProjectChatLog } from './projectChat'
import { useSchemaChat, type ChatScope } from './useSchemaChat'

const { authenticatedFetch, requestSchemaEdit } = vi.hoisted(() => ({ authenticatedFetch: vi.fn(), requestSchemaEdit: vi.fn() }))
vi.mock('./auth/authenticatedFetch', () => ({ authenticatedFetch, requestModelKeyResend: vi.fn() }))
vi.mock('./api', async (importOriginal) => ({
  ...await importOriginal<typeof import('./api')>(),
  requestSchemaEdit,
  listModelOperations: vi.fn(async () => []),
  deleteModelOperation: vi.fn(async () => undefined),
}))

const projectContextId = '51000000-0000-4000-8000-000000000001'
const documentA = '51000000-0000-4000-8001-00000000000a'
const documentB = '51000000-0000-4000-8001-00000000000b'
const id = (n: number) => `51000000-0000-4000-8013-${n.toString().padStart(12, '0')}`

/** A stored chat, and the bodies of the writes made to it, in order. */
function server(stored: { projectChatEntryId: string; entry: ProjectChatEntry }[] = [], failures = 0, clearFailures = 0) {
  const appended: ProjectChatEntry[][] = []
  const deleted: string[] = []
  /** Each clear, as the number of writes made before it. */
  const cleared: number[] = []
  authenticatedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (!init?.method)
      return Response.json({ entries: stored.map((item, index) => ({ ...item, position: index + 1, createdAt: '2026-11-03T10:00:00.000Z' })) })
    if (init.method === 'DELETE') {
      if (url.endsWith('/chat')) {
        if (clearFailures-- > 0) return new Response(null, { status: 503 })
        cleared.push(appended.length)
        return new Response(null, { status: 204 })
      }
      deleted.push(url.split('/').at(-1)!)
      return new Response(null, { status: 204 })
    }
    if (failures-- > 0) return new Response(null, { status: 503 })
    appended.push((JSON.parse(String(init.body)) as { entries: { entry: ProjectChatEntry }[] }).entries.map(({ entry }) => entry))
    return Response.json({ entries: [] }, { status: 201 })
  })
  return { appended, deleted, cleared, kept: () => appended.flat() }
}

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

describe('boundedHistory', () => {
  const message = (text: string, role: ChatHistory[number]['role'] = 'user') => ({ role, text })

  it('keeps a conversation that fits whole', () => {
    const history = [message('a'), message('b', 'assistant')]
    expect(boundedHistory(history, 10)).toBe(history)
  })

  it('keeps the latest messages, says the rest is left out, and names the document they were about', () => {
    const history = [message('about A', 'note'), message('x'.repeat(8)), message('about B', 'note'), message('y'.repeat(8)), message('z'.repeat(8))]
    expect(boundedHistory(history, 16)).toEqual([
      { role: 'note', text: 'Earlier messages are left out.' }, message('about B', 'note'), message('y'.repeat(8)), message('z'.repeat(8)),
    ])
  })

  it('keeps at most the message limit', () => {
    const history = Array.from({ length: 5 }, (_, index) => message(`m${index}`))
    expect(boundedHistory(history, 1_000, 2)).toEqual([{ role: 'note', text: 'Earlier messages are left out.' }, message('m3'), message('m4')])
  })

  it('restores the last document-turn note even when a workflow step note precedes or starts the kept slice (Round 5 MEDIUM #14)', () => {
    const docA = message('The researcher turned to the Source Document “a.pdf”.', 'note')
    const step = message('The researcher chose “Catalog” at the step “Record scope”.', 'note')
    const m1 = message('x'.repeat(12))
    const m2 = message('y'.repeat(12))

    // Case 1: step note sits between document turn and cut -> document turn (not step note) is restored.
    expect(boundedHistory([docA, step, m1, m2], 24)).toEqual([
      { role: 'note', text: 'Earlier messages are left out.' },
      docA,
      m1,
      m2,
    ])

    // Case 2: kept slice starts with the step note itself -> document turn is STILL restored ahead of it.
    expect(boundedHistory([docA, step, m1], step.text.length + m1.text.length)).toEqual([
      { role: 'note', text: 'Earlier messages are left out.' },
      docA,
      step,
      m1,
    ])
  })
})

describe('useProjectChatLog', () => {
  it('writes in order, and a failed write goes again with the next', async () => {
    const { appended } = server([], 1)
    const { result } = renderHook(() => useProjectChatLog(projectContextId))
    await waitFor(() => expect(result.current.loaded).toEqual([]))
    act(() => result.current.keep([{ id: id(1), entry: { kind: 'message', role: 'user', text: 'first' } }]))
    await waitFor(() => expect(result.current.unsaved).toBe(true))
    act(() => result.current.keep([{ id: id(2), entry: { kind: 'message', role: 'user', text: 'second' } }]))
    await waitFor(() => expect(result.current.unsaved).toBe(false))
    expect(appended).toEqual([[{ kind: 'message', role: 'user', text: 'first' }, { kind: 'message', role: 'user', text: 'second' }]])
  })

  it('removes an entry not yet written without a request, and a written one after its write', async () => {
    const { deleted, kept } = server()
    const { result } = renderHook(() => useProjectChatLog(projectContextId))
    await waitFor(() => expect(result.current.loaded).toEqual([]))
    act(() => {
      result.current.keep([{ id: id(1), entry: { kind: 'instruction', text: 'kept' } }, { id: id(2), entry: { kind: 'instruction', text: 'taken back' } }])
      result.current.remove(id(2))
    })
    await waitFor(() => expect(kept()).toEqual([{ kind: 'instruction', text: 'kept' }]))
    act(() => result.current.remove(id(1)))
    await waitFor(() => expect(deleted).toEqual([id(1)]))
  })

  it('clears after the write on its way, never sending what was queued; a failed clear keeps the queue', async () => {
    const { appended, cleared } = server([], 1, 1)
    const { result } = renderHook(() => useProjectChatLog(projectContextId))
    await waitFor(() => expect(result.current.loaded).toEqual([]))
    act(() => result.current.keep([{ id: id(1), entry: { kind: 'message', role: 'user', text: 'unsent' } }]))
    await waitFor(() => expect(result.current.unsaved).toBe(true))
    // The clear fails: the unsent entry is still queued, and goes with the next write.
    await act(() => expect(result.current.clear()).rejects.toThrow('could not be cleared'))
    expect(cleared).toEqual([])
    // It clears now: the queued entry is dropped, never sent.
    await act(() => result.current.clear())
    expect(cleared).toEqual([0])
    expect(result.current.unsaved).toBe(false)
    act(() => result.current.keep([{ id: id(2), entry: { kind: 'message', role: 'user', text: 'after' } }]))
    await waitFor(() => expect(appended).toEqual([[{ kind: 'message', role: 'user', text: 'after' }]]))
  })

  it('keeps nothing without a project', () => {
    const { result } = renderHook(() => useProjectChatLog(null))
    act(() => result.current.keep([{ id: id(1), entry: { kind: 'message', role: 'user', text: 'lost' } }]))
    expect(result.current.loaded).toBeNull()
    expect(authenticatedFetch).not.toHaveBeenCalled()
  })
})

describe('useSchemaChat kept with its project', () => {
  const stored = [
    { projectChatEntryId: id(1), entry: { kind: 'instruction', text: 'Focus on dates' } },
    { projectChatEntryId: id(2), entry: { kind: 'document', sourceDocumentId: documentA, name: 'a.pdf' } },
    { projectChatEntryId: id(3), entry: { kind: 'message', role: 'user', text: 'Add a sender' } },
    { projectChatEntryId: id(4), entry: { kind: 'message', role: 'assistant', text: 'Added.' } },
    { projectChatEntryId: id(5), entry: { kind: 'step', title: 'Run extraction', choice: '▶ Run extraction' } },
  ] satisfies { projectChatEntryId: string; entry: ProjectChatEntry }[]

  function renderChat(scope: ChatScope) {
    const schema = createSchemaEditorController(testSchemaPersistence(), {
      initialDraft: { recordDescription: 'One letter.', schemaNodes: [{ id: 'sender', name: 'sender', type: 'string' }] },
    })
    // The local draft has no revision: the model context names none, so the answer is taken as current.
    vi.spyOn(schema, 'requestModelEdit').mockResolvedValue({ projectContextId, extractionSchemaId: id(9), schemaRevisionId: null } as unknown as SchemaModelContext)
    return renderHook(() => useSchemaChat({ schema, scope }))
  }

  it('reopens with what was said, and says a turn to another document before what is said on it', async () => {
    const { kept } = server(stored)
    requestSchemaEdit.mockResolvedValueOnce({ status: 'answered', answer: 'It has 3 senders.' })
    const { result } = renderChat({ projectContextId, sourceDocumentId: documentB, name: 'b.pdf' })
    await waitFor(() => expect(result.current.messages).toHaveLength(5))
    expect(result.current.instructions.items).toEqual([{ id: id(1), text: 'Focus on dates' }])
    // The instruction is shown where it was said: first, ahead of the turn to a.pdf.
    expect(result.current.messages.slice(0, 2)).toEqual([{ role: 'instruction', id: id(1) }, { role: 'document', sourceDocumentId: documentA, name: 'a.pdf' }])

    await act(() => result.current.send('How many senders?'))

    expect(result.current.messages.slice(5)).toEqual([
      { role: 'document', sourceDocumentId: documentB, name: 'b.pdf' },
      { role: 'user', text: 'How many senders?' },
      { role: 'assistant', text: 'It has 3 senders.' },
    ])
    await waitFor(() => expect(kept()).toEqual([
      { kind: 'document', sourceDocumentId: documentB, name: 'b.pdf' },
      { kind: 'message', role: 'user', text: 'How many senders?' },
      { kind: 'message', role: 'assistant', text: 'It has 3 senders.' },
    ]))
    // The model reads which document each part was about, the current one last, and each step answered (ADR 0034).
    expect(requestSchemaEdit.mock.calls[0]![4]).toEqual([
      { role: 'user', text: 'Focus on dates' },
      { role: 'assistant', text: 'Recorded as an instruction for template generation.' },
      { role: 'note', text: 'The researcher turned to the Source Document “a.pdf”.' },
      { role: 'user', text: 'Add a sender' },
      { role: 'assistant', text: 'Added.' },
      { role: 'note', text: 'The researcher chose “▶ Run extraction” at the step “Run extraction”.' },
      { role: 'note', text: 'The researcher turned to the Source Document “b.pdf”.' },
    ])
  })

  it('keeps no message taken back with Stop', async () => {
    const { kept } = server(stored)
    requestSchemaEdit.mockImplementationOnce((_context, _message, signal: AbortSignal) =>
      new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })))
    const { result } = renderChat({ projectContextId, sourceDocumentId: documentA, name: 'a.pdf' })
    await waitFor(() => expect(result.current.messages).toHaveLength(5))
    let sending!: Promise<void>
    act(() => { sending = result.current.send('Never mind') })
    await waitFor(() => expect(requestSchemaEdit).toHaveBeenCalledOnce())
    act(() => result.current.cancel())
    await act(() => sending)
    expect(result.current.input).toBe('Never mind')
    // Still on a.pdf, as the stored chat last said: no turn, and nothing kept.
    expect(kept()).toEqual([])
  })

  it('clears the conversation where it is kept, then names the document again before what is said next', async () => {
    const { cleared, kept } = server(stored)
    requestSchemaEdit.mockResolvedValueOnce({ status: 'answered', answer: 'Three.' })
    const { result } = renderChat({ projectContextId, sourceDocumentId: documentA, name: 'a.pdf' })
    await waitFor(() => expect(result.current.messages).toHaveLength(5))
    await act(() => result.current.clearConversation())
    expect(cleared).toEqual([0])
    expect(result.current.messages).toEqual([])
    expect(result.current.instructions.items).toEqual([])

    await act(() => result.current.send('How many senders?'))
    await waitFor(() => expect(kept()).toEqual([
      { kind: 'document', sourceDocumentId: documentA, name: 'a.pdf' },
      { kind: 'message', role: 'user', text: 'How many senders?' },
      { kind: 'message', role: 'assistant', text: 'Three.' },
    ]))
    // Nothing from before the clear reaches the model.
    expect(requestSchemaEdit.mock.calls[0]![4]).toEqual([{ role: 'note', text: 'The researcher turned to the Source Document “a.pdf”.' }])
  })

  it('keeps the conversation shown when the clear fails', async () => {
    server(stored, 0, 1)
    const { result } = renderChat({ projectContextId, sourceDocumentId: documentA, name: 'a.pdf' })
    await waitFor(() => expect(result.current.messages).toHaveLength(5))
    await act(() => expect(result.current.clearConversation()).rejects.toThrow('could not be cleared'))
    expect(result.current.messages).toHaveLength(5)
    expect(result.current.instructions.items).toHaveLength(1)
  })

  it('forgets an instruction taken back', async () => {
    const { deleted } = server(stored)
    const { result } = renderChat({ projectContextId, sourceDocumentId: documentA, name: 'a.pdf' })
    await waitFor(() => expect(result.current.instructions.items).toHaveLength(1))
    act(() => result.current.instructions.remove(id(1)))
    await waitFor(() => expect(deleted).toEqual([id(1)]))
  })

  it('drops non-retryable secret_in_message entries permanently without requeuing so later writes succeed', async () => {
    const persisted: { id: string; entry: ProjectChatEntry }[] = []
    const onRejected = vi.fn()
    let secretBlocked = true
    const transport: import('./projectChat').ProjectChatTransport = {
      list: vi.fn(async () => []),
      append: vi.fn(async (_projectId, entries) => {
        for (const item of entries) {
          if (secretBlocked && item.entry.kind === 'instruction' && item.entry.text.includes('sk-live-secret')) {
            throw Object.assign(new Error('Remove the API key from your message before sending.'), {
              code: 'secret_in_message',
              rejectedId: item.id,
            })
          }
          persisted.push(item)
        }
      }),
      clear: vi.fn(async () => {}),
    }

    const { result } = renderHook(() => useProjectChatLog(projectContextId, transport, { onRejected }))
    await waitFor(() => expect(result.current.loaded).toEqual([]))

    // Queue a secret instruction followed by a benign instruction.
    act(() => {
      result.current.keep([
        { id: id(10), entry: { kind: 'instruction', text: 'Use sk-live-secret please' } },
        { id: id(11), entry: { kind: 'instruction', text: 'Keep sender names' } },
      ])
    })

    await waitFor(() => expect(onRejected).toHaveBeenCalledOnce())
    expect(onRejected.mock.calls[0]![0]).toEqual([
      { id: id(10), entry: { kind: 'instruction', text: 'Use sk-live-secret please' } },
    ])
    // Benign entry after the rejected secret flushed cleanly and unsaved stays false.
    await waitFor(() => expect(persisted).toEqual([
      { id: id(11), entry: { kind: 'instruction', text: 'Keep sender names' } },
    ]))
    expect(result.current.unsaved).toBe(false)

    // Even if the connection is later forgotten (secret check relaxed), the rejected secret was dropped and is never retried.
    secretBlocked = false
    act(() => {
      result.current.keep([{ id: id(12), entry: { kind: 'instruction', text: 'Also dates' } }])
    })
    await waitFor(() => expect(persisted).toHaveLength(2))
    expect(JSON.stringify(persisted)).not.toContain('sk-live-secret')
  })

  it('never resurrects entries from an in-flight append that fails transiently after Clear conversation (MEDIUM #10)', async () => {
    const firstAppend = Promise.withResolvers<void>()
    const persisted: { id: string; entry: ProjectChatEntry }[] = []
    let appendCalls = 0
    const transport: import('./projectChat').ProjectChatTransport = {
      list: vi.fn(async () => []),
      append: vi.fn(async (_projectId, entries) => {
        appendCalls += 1
        if (appendCalls === 1) return firstAppend.promise
        persisted.push(...entries)
      }),
      clear: vi.fn(async () => {}),
    }

    const { result } = renderHook(() => useProjectChatLog(projectContextId, transport))
    await waitFor(() => expect(result.current.loaded).toEqual([]))

    // Start an append that is still in-flight when Clear conversation is confirmed.
    act(() => {
      result.current.keep([{ id: id(20), entry: { kind: 'instruction', text: 'Old cleared instruction' } }])
    })
    await waitFor(() => expect(appendCalls).toBe(1))

    let clearing!: Promise<void>
    act(() => { clearing = result.current.clear() })
    // The pre-Clear append fails transiently: Clear MUST NOT allow those entries back into the queue.
    await act(async () => {
      firstAppend.reject(new Error('Transient network error'))
      await clearing
    })
    expect(result.current.unsaved).toBe(false)

    // Subsequent benign write succeeds without resurrecting the old cleared instruction.
    act(() => {
      result.current.keep([{ id: id(21), entry: { kind: 'instruction', text: 'Fresh instruction' } }])
    })
    await waitFor(() => expect(persisted).toHaveLength(1))
    expect(persisted).toEqual([{ id: id(21), entry: { kind: 'instruction', text: 'Fresh instruction' } }])
  })

  it('restores both an in-flight failed append batch and queued entries when Clear also fails (Round 5 MEDIUM #13)', async () => {
    const firstAppend = Promise.withResolvers<void>()
    const persisted: { id: string; entry: ProjectChatEntry }[] = []
    let appendCalls = 0
    const transport: import('./projectChat').ProjectChatTransport = {
      list: vi.fn(async () => []),
      append: vi.fn(async (_projectId, entries) => {
        appendCalls += 1
        if (appendCalls === 1) return firstAppend.promise
        persisted.push(...entries)
      }),
      clear: vi.fn(async () => {
        throw new Error('Offline during clear')
      }),
    }

    const { result } = renderHook(() => useProjectChatLog(projectContextId, transport))
    await waitFor(() => expect(result.current.loaded).toEqual([]))

    // Start append A (in flight) and queue B behind it.
    act(() => {
      result.current.keep([{ id: id(30), entry: { kind: 'message', role: 'user', text: 'In-flight entry A' } }])
    })
    await waitFor(() => expect(appendCalls).toBe(1))
    act(() => {
      result.current.keep([{ id: id(31), entry: { kind: 'message', role: 'user', text: 'Queued entry B' } }])
    })

    // Trigger Clear while A is in flight; then BOTH A's append and Clear fail.
    let clearing!: Promise<void>
    act(() => { clearing = result.current.clear() })
    await act(async () => {
      firstAppend.reject(new Error('Network down'))
      await expect(clearing).rejects.toThrow('Offline during clear')
    })
    expect(result.current.unsaved).toBe(true)

    // Once connection recovers, next write flushes A, B, and C in exact order without losing A.
    act(() => {
      result.current.keep([{ id: id(32), entry: { kind: 'message', role: 'user', text: 'After recovery C' } }])
    })
    await waitFor(() => expect(persisted).toHaveLength(3))
    expect(persisted.map(item => item.id)).toEqual([id(30), id(31), id(32)])
    expect(result.current.unsaved).toBe(false)
  })

  it('never resurrects a removed instruction when its in-flight append fails transiently (Round 6 MEDIUM #8)', async () => {
    const firstAppend = Promise.withResolvers<void>()
    const persisted: { id: string; entry: ProjectChatEntry }[] = []
    const removedOnServer: string[] = []
    let appendCalls = 0
    const transport: import('./projectChat').ProjectChatTransport = {
      list: vi.fn(async () => []),
      append: vi.fn(async (_projectId, entries) => {
        appendCalls += 1
        if (appendCalls === 1) return firstAppend.promise
        persisted.push(...entries)
      }),
      remove: vi.fn(async (_projectId, entryId) => {
        removedOnServer.push(entryId)
      }),
      clear: vi.fn(async () => {}),
    }

    const { result } = renderHook(() => useProjectChatLog(projectContextId, transport))
    await waitFor(() => expect(result.current.loaded).toEqual([]))

    // Start an append containing instruction 40 (removed mid-flight) and instruction 41 (kept).
    act(() => {
      result.current.keep([
        { id: id(40), entry: { kind: 'instruction', text: 'Removed during flight' } },
        { id: id(41), entry: { kind: 'instruction', text: 'Kept sibling' } },
      ])
    })
    await waitFor(() => expect(appendCalls).toBe(1))

    // Remove instruction 40 while the append is still in flight, then fail the append transiently.
    act(() => {
      result.current.remove(id(40))
    })
    await act(async () => {
      firstAppend.reject(new Error('Temporary disconnect'))
      await Promise.resolve()
    })
    await waitFor(() => expect(result.current.unsaved).toBe(true))

    // A later message flushes the retry queue -> ONLY kept instruction 41 and new message 42 are persisted;
    // removed instruction 40 MUST NOT return, AND the idempotent server delete MUST still fire in case
    // the failed append committed 40 before failing ambiguously (Round 7 MEDIUM #6).
    act(() => {
      result.current.keep([{ id: id(42), entry: { kind: 'message', role: 'user', text: 'Next message' } }])
    })
    await waitFor(() => expect(persisted).toHaveLength(2))
    expect(persisted.map(item => item.id)).toEqual([id(41), id(42)])
    expect(removedOnServer).toEqual([id(40)])
    expect(result.current.unsaved).toBe(false)
  })

  it('flush() drains both in-flight and queued chat writes before shutdown and rejects on retryable failure (Round 7 HIGH #2)', async () => {
    const firstAppend = Promise.withResolvers<void>()
    const persisted: { id: string; entry: ProjectChatEntry }[] = []
    let appendCalls = 0
    let failNext = false
    const transport: import('./projectChat').ProjectChatTransport = {
      list: vi.fn(async () => []),
      append: vi.fn(async (_projectId, entries) => {
        appendCalls += 1
        if (appendCalls === 1) {
          await firstAppend.promise
          persisted.push(...entries)
          return
        }
        if (failNext) throw new Error('Keyring locked')
        persisted.push(...entries)
      }),
      clear: vi.fn(async () => {}),
    }

    const { result } = renderHook(() => useProjectChatLog(projectContextId, transport))
    await waitFor(() => expect(result.current.loaded).toEqual([]))

    // Start entry 50 (in flight) and queue entry 51 behind it.
    act(() => {
      result.current.keep([{ id: id(50), entry: { kind: 'message', role: 'user', text: 'Question' } }])
    })
    await waitFor(() => expect(appendCalls).toBe(1))
    act(() => {
      result.current.keep([{ id: id(51), entry: { kind: 'message', role: 'assistant', text: 'Answer' } }])
    })

    // flush() waits for BOTH the in-flight entry 50 AND queued entry 51 to commit.
    let flushed = false
    const flushPromise = result.current.flush().then(() => { flushed = true })
    await Promise.resolve()
    expect(flushed).toBe(false)

    await act(async () => {
      firstAppend.resolve()
      await flushPromise
    })
    expect(flushed).toBe(true)
    expect(persisted.map(item => item.id)).toEqual([id(50), id(51)])

    // When a retryable write fails, flush() rejects so Quit FREE aborts instead of losing chat turns.
    failNext = true
    act(() => {
      result.current.keep([{ id: id(52), entry: { kind: 'message', role: 'user', text: 'Unsaved turn' } }])
    })
    await expect(result.current.flush()).rejects.toThrow('Keyring locked')
  })

  it('deletes a previously dispatched entry removed after a retryable append failure and clears error state (Round 8 MEDIUM #4)', async () => {
    const removedOnServer: string[] = []
    let appendAttempts = 0
    const transport: import('./projectChat').ProjectChatTransport = {
      list: vi.fn(async () => []),
      append: vi.fn(async () => {
        appendAttempts += 1
        // Ambiguous failure: server may have committed before the ack was lost.
        throw new Error('Ack lost after commit')
      }),
      remove: vi.fn(async (_projectId, entryId) => {
        removedOnServer.push(entryId)
      }),
      clear: vi.fn(async () => {}),
    }

    const { result } = renderHook(() => useProjectChatLog(projectContextId, transport))
    await waitFor(() => expect(result.current.loaded).toEqual([]))

    // Append fails retryably -> entry 60 is requeued and unsaved becomes true.
    act(() => {
      result.current.keep([{ id: id(60), entry: { kind: 'instruction', text: 'Committed before ack drop' } }])
    })
    await waitFor(() => expect(result.current.unsaved).toBe(true))
    expect(appendAttempts).toBe(1)

    // Researcher removes entry 60 AFTER the failure surfaced -> MUST still issue server delete
    // (never treating a requeued dispatched entry as unsent) AND clear lastWriteErrorRef/unsaved!
    act(() => {
      result.current.remove(id(60))
    })
    await waitFor(() => expect(removedOnServer).toEqual([id(60)]))
    await waitFor(() => expect(result.current.unsaved).toBe(false))
    await expect(result.current.flush()).resolves.toBeUndefined()
    expect(appendAttempts).toBe(1)
  })

  it('retries failed instruction deletions across later appends and blocks flush() until the delete succeeds (Round 8 MEDIUM #5)', async () => {
    const persisted: { id: string; entry: ProjectChatEntry }[] = []
    const deleted: string[] = []
    let failDelete = true
    let deleteAttempts = 0
    const transport: import('./projectChat').ProjectChatTransport = {
      list: vi.fn(async () => [{ id: id(70), entry: { kind: 'instruction' as const, text: 'Persisted instruction' } }]),
      append: vi.fn(async (_projectId, entries) => {
        persisted.push(...entries)
      }),
      remove: vi.fn(async (_projectId, entryId) => {
        deleteAttempts += 1
        if (failDelete) throw new Error('IPC delete failed')
        deleted.push(entryId)
      }),
      clear: vi.fn(async () => {}),
    }

    const { result } = renderHook(() => useProjectChatLog(projectContextId, transport))
    await waitFor(() => expect(result.current.loaded).toHaveLength(1))

    // Deleting persisted entry 70 fails transiently -> unsaved becomes true and flush() rejects.
    act(() => {
      result.current.remove(id(70))
    })
    await waitFor(() => expect(deleteAttempts).toBe(1))
    await waitFor(() => expect(result.current.unsaved).toBe(true))

    // A subsequent successful append MUST NOT clear unsaved while delete 70 is still failing!
    act(() => {
      result.current.keep([{ id: id(71), entry: { kind: 'message', role: 'user', text: 'Follow-up turn' } }])
    })
    await waitFor(() => expect(persisted.map(item => item.id)).toEqual([id(71)]))
    await waitFor(() => expect(deleteAttempts).toBe(2))
    expect(result.current.unsaved).toBe(true)
    await expect(result.current.flush()).rejects.toThrow('IPC delete failed')

    // Once transient delete failure clears, flush() retries and commits delete 70 cleanly.
    failDelete = false
    await act(async () => {
      await result.current.flush()
    })
    expect(deleted).toEqual([id(70)])
    expect(result.current.unsaved).toBe(false)
  })

  it('preserves earlier retryable queued instructions when a later independent entry is atomically rejected (Round 12 #9)', async () => {
    const persisted: { id: string; entry: ProjectChatEntry }[] = []
    const onRejected = vi.fn()
    let keychainLocked = true
    const transport: import('./projectChat').ProjectChatTransport = {
      list: vi.fn(async () => []),
      append: vi.fn(async (_projectId: string, entries: readonly { id: string; entry: ProjectChatEntry }[]) => {
        if (keychainLocked) throw new Error('Keychain locked')
        // Simulate Desktop atomic multi-item batch screening (no rejectedId).
        if (entries.some(item => item.entry.kind === 'instruction' && item.entry.text.includes('https://user:pass@host'))) {
          throw Object.assign(new Error('Remove the API key from your message before sending.'), {
            code: 'secret_in_message',
          })
        }
        persisted.push(...entries)
      }),
      clear: vi.fn(async () => {}),
    }

    const { result } = renderHook(() => useProjectChatLog(projectContextId, transport, { onRejected }))
    await waitFor(() => expect(result.current.loaded).toEqual([]))

    // 1. Valid instruction I1 queued while keychain is locked -> fails retryably and stays queued in its own group.
    act(() => {
      result.current.keep([
        { id: id(80), entry: { kind: 'document', sourceDocumentId: documentA, name: 'a.pdf' } },
        { id: id(81), entry: { kind: 'instruction', text: 'Keep author names' } },
      ])
    })
    await waitFor(() => expect(result.current.unsaved).toBe(true))

    // 2. Second independent instruction I2 containing an auth URL is queued while still locked.
    act(() => {
      result.current.keep([
        { id: id(82), entry: { kind: 'document', sourceDocumentId: documentA, name: 'a.pdf' } },
        { id: id(83), entry: { kind: 'instruction', text: 'Check https://user:pass@host/api' } },
      ])
    })
    await waitFor(() => expect(result.current.unsaved).toBe(true))

    // 3. Keychain unlocks -> flush drains each logical group separately: I1 MUST persist cleanly while ONLY I2 is rejected!
    keychainLocked = false
    await act(async () => {
      await result.current.flush()
    })
    expect(persisted).toEqual([
      { id: id(80), entry: { kind: 'document', sourceDocumentId: documentA, name: 'a.pdf' } },
      { id: id(81), entry: { kind: 'instruction', text: 'Keep author names' } },
    ])
    expect(onRejected).toHaveBeenCalledOnce()
    expect(onRejected.mock.calls[0]![0]).toEqual([
      { id: id(83), entry: { kind: 'instruction', text: 'Check https://user:pass@host/api' } },
    ])
    expect(result.current.unsaved).toBe(false)
  })

  it('ignores a stale initial list() that resolves after clear() so the next doc-A message keeps its document marker (Round 14 #17)', async () => {
    const initialListGate = Promise.withResolvers<{ id: string; entry: ProjectChatEntry }[]>()
    const appendsAfterClear: { id: string; entry: ProjectChatEntry }[][] = []
    let cleared = false
    const transport: import('./projectChat').ProjectChatTransport = {
      // Intentionally resolves even after signal aborts, simulating a late HTTP/IPC response.
      list: vi.fn(() => initialListGate.promise),
      append: vi.fn(async (_projectId: string, entries: readonly { id: string; entry: ProjectChatEntry }[]) => {
        if (cleared) appendsAfterClear.push([...entries])
      }),
      clear: vi.fn(async () => { cleared = true }),
    }

    const { result } = renderHook(() => useProjectChatLog(projectContextId, transport))
    await waitFor(() => expect(transport.list).toHaveBeenCalledOnce())

    // Append a guided step and clear BEFORE the initial GET resolves.
    await act(async () => {
      result.current.keep([
        { id: id(90), entry: { kind: 'document', sourceDocumentId: documentA, name: 'a.pdf' } },
        { id: id(91), entry: { kind: 'step', title: 'Scope', choice: 'Article' } },
      ])
      await result.current.flush()
      await result.current.clear()
    })

    // Deliver the delayed initial GET ending on documentA.
    await act(async () => {
      initialListGate.resolve([
        { id: id(92), entry: { kind: 'document', sourceDocumentId: documentA, name: 'a.pdf' } },
        { id: id(93), entry: { kind: 'message', role: 'user', text: 'Old pre-clear message' } },
      ])
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(result.current.loaded).toEqual([])

    // Next message on documentA MUST NOT drop its document marker during dispatch deduplication.
    await act(async () => {
      result.current.keep([
        { id: id(94), entry: { kind: 'document', sourceDocumentId: documentA, name: 'a.pdf' } },
        { id: id(95), entry: { kind: 'message', role: 'user', text: 'Fresh post-clear message' } },
      ])
      await result.current.flush()
    })
    expect(appendsAfterClear).toEqual([[
      { id: id(94), entry: { kind: 'document', sourceDocumentId: documentA, name: 'a.pdf' } },
      { id: id(95), entry: { kind: 'message', role: 'user', text: 'Fresh post-clear message' } },
    ]])
  })
})
