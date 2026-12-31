// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ResultCorrectionProposal } from '../shared/resultCorrection.contract'
import { useRailCorrections } from './useRailReview'
import { NO_RESULTS_REPLY, useResultCorrections, type CorrectionTarget, type ResultCorrectionsTransport } from './useResultCorrections'

const { requestResultCorrections, deleteModelOperation, durableRequest } = vi.hoisted(() => ({
  requestResultCorrections: vi.fn(), deleteModelOperation: vi.fn(async () => {}), durableRequest: vi.fn(async () => ({})),
}))
vi.mock('./api', async (importOriginal) => ({ ...await importOriginal<typeof import('./api')>(), requestResultCorrections, deleteModelOperation }))
vi.mock('./durableExtractionApi', async (importOriginal) => ({ ...await importOriginal<typeof import('./durableExtractionApi')>(), durableRequest }))

afterEach(() => { cleanup(); vi.clearAllMocks() })

const TARGET: CorrectionTarget = { extractionId: 'extraction-1', snapshotVersion: null }
const PROPOSAL: ResultCorrectionProposal = {
  extractionId: 'extraction-1', snapshotVersion: 3, reply: 'Record 3 changed.', dropped: [],
  corrections: [
    { valueId: 'v/year', label: 'Record 3 · year', action: 'EDITED', current: 1845, value: 1854, expectedRevision: 0, reason: null },
    { valueId: 'v-name', label: 'Record 3 · name', action: 'REJECTED', current: 'Ane', expectedRevision: 2, reason: null },
  ],
}

it('returns from History to the extraction whose correction arrived, even when it is an older run', async () => {
  const onView = vi.fn()
  const chat = { appendMessage: vi.fn(), proposeTemplateChange: vi.fn() }
  const hook = renderHook(({ view }: { view: 'history' | 'results' }) =>
    useRailCorrections({ chat, target: TARGET, onSaved: vi.fn(), view, onView }),
    { initialProps: { view: 'results' as 'history' | 'results' } })
  let finish!: (proposal: ResultCorrectionProposal) => void
  requestResultCorrections.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  let pending!: Promise<void>
  act(() => { pending = hook.result.current.corrections.propose('Record 3 is 1854', []) })
  hook.rerender({ view: 'history' })
  await act(async () => { finish(PROPOSAL); await pending })
  expect(onView).toHaveBeenCalledExactlyOnceWith('results', TARGET.extractionId)
  expect(hook.result.current.proposed?.extractionId).toBe(TARGET.extractionId)
})

function setup(target: CorrectionTarget | null = TARGET) {
  const say = vi.fn()
  const onSaved = vi.fn()
  const hook = renderHook((props: { target: CorrectionTarget | null }) => useResultCorrections({ target: props.target, say, onSaved }), { initialProps: { target } })
  return { hook, say, onSaved }
}

it('hands a template change on with the conversation through the request, after the changes it can make now', async () => {
  const say = vi.fn(), onTemplateChange = vi.fn()
  const hook = renderHook(() => useResultCorrections({ target: TARGET, say, onSaved: vi.fn(), onTemplateChange }))
  const history = [{ role: 'assistant' as const, text: 'Results ready.' }]
  requestResultCorrections.mockResolvedValueOnce({ ...PROPOSAL, corrections: [], reply: null, templateChange: 'Add a field "parish" (text).' })
  await act(() => hook.result.current.propose('Add the parish', history))
  expect(hook.result.current.pending).toBeNull()
  expect(say).not.toHaveBeenCalled()
  expect(onTemplateChange).toHaveBeenCalledExactlyOnceWith('Add a field "parish" (text).', [...history, { role: 'user', text: 'Add the parish' }])
  // Changes it can make now still wait for the researcher beside it.
  requestResultCorrections.mockResolvedValueOnce({ ...PROPOSAL, templateChange: 'Add a field "parish" (text).' })
  await act(() => hook.result.current.propose('Record 3 is 1854, and add the parish', []))
  expect(hook.result.current.pending?.proposal.corrections).toHaveLength(2)
  expect(onTemplateChange).toHaveBeenCalledTimes(2)
})

it('offers a new run for what the template holds but the values cannot take, after the changes, until it is set aside (ADR 0042)', async () => {
  const { hook, say } = setup()
  requestResultCorrections.mockResolvedValueOnce({ ...PROPOSAL, corrections: [], reply: 'Record 12 was missed.', rerun: 'Record 12 is not in the results.' })
  await act(() => hook.result.current.propose('Record 12 is missing', []))
  expect(say).toHaveBeenCalledExactlyOnceWith('Record 12 was missed.')
  expect(hook.result.current.pending).toBeNull()
  expect(hook.result.current.rerun).toMatchObject({ reason: 'Record 12 is not in the results.' })
  act(() => hook.result.current.dismissRerun!())
  expect(hook.result.current.rerun).toBeNull()
  // Beside changes it can make now; another result shown ends it.
  requestResultCorrections.mockResolvedValueOnce({ ...PROPOSAL, rerun: 'Record 12 is not in the results.' })
  await act(() => hook.result.current.propose('Record 3 is 1854, and record 12 is missing', []))
  expect(hook.result.current.pending?.proposal.corrections).toHaveLength(2)
  expect(hook.result.current.rerun).not.toBeNull()
  hook.rerender({ target: { extractionId: 'extraction-2', snapshotVersion: null } })
  expect(hook.result.current.rerun).toBeNull()
})

it('asks with where the message was said (ADR 0043)', async () => {
  const { hook } = setup()
  requestResultCorrections.mockResolvedValueOnce(PROPOSAL)
  await act(() => hook.result.current.propose('the date is wrong', [], 'template'))
  expect(requestResultCorrections).toHaveBeenCalledWith(TARGET, 'the date is wrong', expect.any(AbortSignal), expect.any(String), [], 'template')
})

it('says the reply when there are no changes and nothing to hand on', async () => {
  const say = vi.fn()
  const hook = renderHook(() => useResultCorrections({ target: TARGET, say, onSaved: vi.fn(), onTemplateChange: vi.fn() }))
  requestResultCorrections.mockResolvedValueOnce({ ...PROPOSAL, corrections: [], reply: 'Which record?', templateChange: null })
  await act(() => hook.result.current.propose('fix it', []))
  expect(say).toHaveBeenCalledExactlyOnceWith('Which record?')
})

it('holds a proposal for the result shown, with what the model said', async () => {
  requestResultCorrections.mockResolvedValueOnce(PROPOSAL)
  const { hook, say } = setup()
  const history = [{ role: 'user' as const, text: 'Run it' }]
  await act(() => hook.result.current.propose('The year of record 3 is 1854', history))
  expect(requestResultCorrections.mock.calls[0]!.slice(0, 2)).toEqual([TARGET, 'The year of record 3 is 1854'])
  expect(requestResultCorrections.mock.calls[0]![4]).toEqual(history)
  expect(hook.result.current.pending).toEqual({ request: 1, proposal: PROPOSAL })
  expect(say).toHaveBeenCalledExactlyOnceWith('Record 3 changed.')
})

it('says what the model said, and what it left out, when it proposes nothing', async () => {
  requestResultCorrections.mockResolvedValueOnce({ ...PROPOSAL, corrections: [], reply: 'Which record?', dropped: ['A change to "v9", which is not a listed value.'] })
  const { hook, say } = setup()
  await act(() => hook.result.current.propose('fix it', []))
  expect(hook.result.current.pending).toBeNull()
  expect(say).toHaveBeenCalledExactlyOnceWith('Which record?\n\nLeft out: A change to "v9", which is not a listed value.')
})

it('says there is nothing to change without a result, and asks for nothing', async () => {
  const { hook, say } = setup(null)
  await act(() => hook.result.current.propose('fix it', []))
  expect(requestResultCorrections).not.toHaveBeenCalled()
  expect(say).toHaveBeenCalledExactlyOnceWith(NO_RESULTS_REPLY)
})

it('saves each change as Results saves a correction, guiding later Extractions as one does, without Evidence and with only the saved value (no chat text or reason), and reads the result again', async () => {
  requestResultCorrections.mockResolvedValueOnce(PROPOSAL)
  const { hook, say, onSaved } = setup()
  await act(() => hook.result.current.propose('fix record 3', []))
  await act(() => hook.result.current.save())
  expect(durableRequest.mock.calls).toEqual([
    ['/api/extractions/extraction-1/durable/values/v%2Fyear', { expectedRevision: 0, snapshotVersion: 3, action: 'EDITED', value: 1854, evidence: [], included: true }],
    ['/api/extractions/extraction-1/durable/values/v-name', { expectedRevision: 2, snapshotVersion: 3, action: 'REJECTED', evidence: [], included: true }],
  ])
  expect(onSaved).toHaveBeenCalledOnce()
  expect(hook.result.current.pending).toBeNull()
  expect(say).toHaveBeenLastCalledWith('Saved 2 changes to the results.')
})

it('says which changes a newer correction overtook, and keeps the others saved', async () => {
  requestResultCorrections.mockResolvedValueOnce(PROPOSAL)
  durableRequest.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('Another view saved a newer correction.'))
  const { hook, say, onSaved } = setup()
  await act(() => hook.result.current.propose('fix record 3', []))
  await act(() => hook.result.current.save())
  expect(onSaved).toHaveBeenCalledOnce()
  expect(say).toHaveBeenLastCalledWith('Saved 1 of 2 changes. Not saved: Record 3 · name: Another view saved a newer correction.')
})

it('drops a proposal once another Extraction is shown', async () => {
  requestResultCorrections.mockResolvedValueOnce(PROPOSAL)
  const { hook } = setup()
  await act(() => hook.result.current.propose('fix record 3', []))
  hook.rerender({ target: { extractionId: 'extraction-2', snapshotVersion: null } })
  expect(hook.result.current.pending).toBeNull()
})

it('stops a proposal being asked for, on the server too', async () => {
  requestResultCorrections.mockImplementationOnce((_target, _message, signal: AbortSignal) =>
    new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))))
  const { hook, say } = setup()
  let proposing!: Promise<void>
  act(() => { proposing = hook.result.current.propose('fix record 3', []) })
  expect(hook.result.current.busy).toBe('proposing')
  await act(async () => { hook.result.current.stop(); await proposing })
  expect(deleteModelOperation).toHaveBeenCalledWith(`correct:${requestResultCorrections.mock.calls[0]![3]}`)
  expect(hook.result.current.busy).toBeNull()
  expect(say).not.toHaveBeenCalled()
})

it('aborts and discards an in-flight proposal when switching to another document, snapshot, or read-only target', async () => {
  // 1. Switch PDF A -> PDF B while A's request is in flight: abort signal fires and late resolution is discarded.
  let signalA!: AbortSignal
  const deferredA = Promise.withResolvers<ResultCorrectionProposal>()
  requestResultCorrections.mockImplementationOnce((_target, _message, signal: AbortSignal) => {
    signalA = signal
    return deferredA.promise
  })
  const say = vi.fn()
  const onSaved = vi.fn()
  const onTemplateChange = vi.fn()
  const hook = renderHook(
    (props: { target: CorrectionTarget | null }) =>
      useResultCorrections({ target: props.target, say, onSaved, onTemplateChange }),
    { initialProps: { target: { extractionId: 'extraction-A', snapshotVersion: 1 } as CorrectionTarget | null } },
  )

  let proposingA!: Promise<void>
  act(() => { proposingA = hook.result.current.propose('Fix record 1 on A', []) })
  expect(hook.result.current.busy).toBe('proposing')
  expect(signalA.aborted).toBe(false)

  // Switch to PDF B before A's response resolves.
  hook.rerender({ target: { extractionId: 'extraction-B', snapshotVersion: 1 } })
  expect(signalA.aborted).toBe(true)
  expect(hook.result.current.busy).toBeNull()

  // Even if the transport ignores abort and resolves A's response late, it MUST NOT attach to B.
  await act(async () => {
    deferredA.resolve({
      ...PROPOSAL,
      extractionId: 'extraction-A',
      snapshotVersion: 1,
      rerun: 'Missed record on A',
      templateChange: 'Add field on A',
    })
    await proposingA
  })
  expect(hook.result.current.pending).toBeNull()
  expect(hook.result.current.rerun).toBeNull()
  expect(say).not.toHaveBeenCalled()
  expect(onTemplateChange).not.toHaveBeenCalled()
  await act(() => hook.result.current.save())
  expect(durableRequest).not.toHaveBeenCalled()

  // 2. Switch snapshotVersion on the same extraction (e.g. snapshot 2 -> snapshot 1) or to null (read-only): also aborts & discards.
  let signalSnap!: AbortSignal
  const deferredSnap = Promise.withResolvers<ResultCorrectionProposal>()
  requestResultCorrections.mockImplementationOnce((_target, _message, signal: AbortSignal) => {
    signalSnap = signal
    return deferredSnap.promise
  })
  hook.rerender({ target: { extractionId: 'extraction-B', snapshotVersion: 2 } })
  let proposingSnap!: Promise<void>
  act(() => { proposingSnap = hook.result.current.propose('Fix B v2', []) })
  expect(signalSnap.aborted).toBe(false)

  hook.rerender({ target: null })
  expect(signalSnap.aborted).toBe(true)
  await act(async () => {
    deferredSnap.resolve({ ...PROPOSAL, extractionId: 'extraction-B', snapshotVersion: 2 })
    await proposingSnap
  })
  expect(hook.result.current.pending).toBeNull()
  expect(say).not.toHaveBeenCalled()
})

it('attributes correction save() completion message to the origin document when switching documents mid-save (MEDIUM #9)', async () => {
  const saveDeferred = Promise.withResolvers<void>()
  const say = vi.fn()
  const onSaved = vi.fn()
  const docA = { sourceDocumentId: 'doc-A', name: 'a.pdf' }
  const docB = { sourceDocumentId: 'doc-B', name: 'b.pdf' }
  const transport: import('./useResultCorrections').ResultCorrectionsTransport = {
    propose: vi.fn(async () => ({ ...PROPOSAL, extractionId: 'ext-A', snapshotVersion: 1 })),
    saveValue: vi.fn(() => saveDeferred.promise),
    cancel: vi.fn(async () => {}),
  }

  const hook = renderHook(
    (props: { target: CorrectionTarget | null; document: { sourceDocumentId: string; name: string } }) =>
      useResultCorrections({ target: props.target, document: props.document, say, onSaved, transport }),
    { initialProps: { target: { extractionId: 'ext-A', snapshotVersion: 1 } as CorrectionTarget | null, document: docA } },
  )

  await act(() => hook.result.current.propose('Fix record 1 on A', []))
  expect(hook.result.current.pending).not.toBeNull()

  // Start saving on doc A, then switch active document to doc B while saveValue is still in-flight.
  let saving!: Promise<void>
  act(() => { saving = hook.result.current.save() })
  hook.rerender({ target: { extractionId: 'ext-B', snapshotVersion: 1 }, document: docB })
  await act(async () => {
    saveDeferred.resolve()
    await saving
  })

  expect(say).toHaveBeenCalledWith('Saved 2 changes to the results.', docA)
})

it('flush() awaits an in-flight correction save batch and rejects if any value fails to save (Round 8 HIGH #2)', async () => {
  const firstSave = Promise.withResolvers<void>()
  const secondSave = Promise.withResolvers<void>()
  let callIndex = 0
  const committed: string[] = []
  const say = vi.fn()
  const onSaved = vi.fn()
  const transport: import('./useResultCorrections').ResultCorrectionsTransport = {
    propose: vi.fn(async () => ({ ...PROPOSAL, extractionId: 'ext-A', snapshotVersion: 1 })),
    saveValue: vi.fn(async (_proposal, correction) => {
      callIndex += 1
      if (callIndex === 1) await firstSave.promise
      else await secondSave.promise
      committed.push(correction.valueId)
    }),
    cancel: vi.fn(async () => {}),
  }

  const hook = renderHook(() =>
    useResultCorrections({
      target: { extractionId: 'ext-A', snapshotVersion: 1 },
      say,
      onSaved,
      transport,
    }),
  )

  await act(() => hook.result.current.propose('Fix both fields', []))
  let saving!: Promise<void>
  act(() => { saving = hook.result.current.save() })
  expect(hook.result.current.hasPending?.()).toBe(true)

  // Calling flush() mid-batch MUST wait until ALL corrections finish committing before resolving.
  let flushed = false
  const flushPromise = hook.result.current.flush!().then(() => { flushed = true })
  await act(async () => {
    firstSave.resolve()
    await Promise.resolve()
  })
  expect(flushed).toBe(false)
  expect(committed).toEqual(['v/year'])

  await act(async () => {
    secondSave.resolve()
    await flushPromise
    await saving
  })
  expect(flushed).toBe(true)
  expect(committed).toEqual(['v/year', 'v-name'])
  expect(hook.result.current.hasPending?.()).toBe(false)

  // Partial failure mid-batch: flush() waits for the loop and REJECTS so Quit/Navigation aborts.
  const partialSecond = Promise.withResolvers<void>()
  let secondAttempt = 0
  ;(transport.saveValue as ReturnType<typeof vi.fn>).mockImplementation(async (_proposal, correction) => {
    secondAttempt += 1
    if (secondAttempt === 1) return
    await partialSecond.promise
    throw new Error(`Rejected ${correction.valueId}`)
  })
  await act(() => hook.result.current.propose('Fix again', []))
  let partialSave!: Promise<void>
  act(() => { partialSave = hook.result.current.save() })
  const failingFlush = hook.result.current.flush!()
  await act(async () => {
    partialSecond.resolve()
    await expect(failingFlush).rejects.toThrow(/Saved 1 of 2 result corrections.*Rejected v-name/)
    await partialSave
  })
  expect(hook.result.current.hasPending?.()).toBe(false)
})

it('forwards proposal.editToken to onTemplateChange when present (Round 13 #1)', async () => {
  const EDIT_TOKEN = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const onTemplateChange = vi.fn()
  const transport: ResultCorrectionsTransport = {
    propose: vi.fn(async () => ({
      extractionId: 'ext-1',
      snapshotVersion: 1,
      corrections: [],
      reply: 'This needs a new field.',
      dropped: [],
      templateChange: 'Add field notes',
      rerun: null,
      editToken: EDIT_TOKEN,
    })),
    saveValue: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
  }

  const hook = renderHook(() =>
    useResultCorrections({
      target: { extractionId: 'ext-1', snapshotVersion: 1 },
      say: vi.fn(),
      onSaved: vi.fn(),
      onTemplateChange,
      transport,
    }),
  )
  await act(() => hook.result.current.propose('Add notes field', [{ role: 'user', text: 'Earlier' }], 'results'))
  expect(onTemplateChange).toHaveBeenCalledExactlyOnceWith(
    'Add field notes',
    [{ role: 'user', text: 'Earlier' }, { role: 'user', text: 'Add notes field' }],
    EDIT_TOKEN,
  )
})

it('treats discard() as a no-op while an accepted correction batch is actively saving (Round 18 #12)', async () => {
  const saveGate = Promise.withResolvers<void>()
  const transport: ResultCorrectionsTransport = {
    propose: vi.fn(async () => ({
      extractionId: 'ext-1',
      snapshotVersion: 1,
      reply: null,
      dropped: [],
      corrections: [{
        valueId: 'v-1',
        label: 'Record 1 · sender',
        action: 'EDITED' as const,
        current: 'Old',
        value: 'New',
        expectedRevision: 0,
        reason: 'fix typo',
      }],
    })),
    saveValue: vi.fn(async () => saveGate.promise),
    cancel: vi.fn(async () => {}),
  }
  const hook = renderHook(() =>
    useResultCorrections({
      target: { extractionId: 'ext-1', snapshotVersion: 1 },
      say: vi.fn(),
      onSaved: vi.fn(),
      transport,
    }),
  )
  await act(() => hook.result.current.propose('Fix record 1', []))
  expect(hook.result.current.pending).not.toBeNull()

  let saving!: Promise<void>
  act(() => { saving = hook.result.current.save() })
  expect(hook.result.current.busy).toBe('saving')

  // Calling discard() mid-save MUST NOT remove pending or hide the saving progress!
  act(() => { hook.result.current.discard() })
  expect(hook.result.current.pending).not.toBeNull()
  expect(hook.result.current.busy).toBe('saving')

  await act(async () => {
    saveGate.resolve()
    await saving
  })
  expect(hook.result.current.pending).toBeNull()
  expect(hook.result.current.busy).toBeNull()
})
