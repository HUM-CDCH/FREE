// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { SchemaRevision } from '../shared/schemaRevision.contract'
import type { SchemaEditResponse } from '../shared/schemaEdit.contract'
import { createSchemaEditorController, durableSchemaPersistence, type SchemaEditorController } from './currentSchemaRevision'
import { NO_ACTION_REPLY, NO_TEMPLATE_REPLY, NO_TEMPLATE_RESULTS_REPLY, useSchemaChat, type SchemaChatTransport } from './useSchemaChat'
import type { ChatOffer } from './chatGuide'

const { requestSchemaEdit, requestSchemaChat, deleteModelOperation, listModelOperations } = vi.hoisted(() => ({
  requestSchemaEdit: vi.fn(), requestSchemaChat: vi.fn(), deleteModelOperation: vi.fn(async () => {}), listModelOperations: vi.fn(async () => []),
}))
vi.mock('./api', async importOriginal => ({ ...await importOriginal<typeof import('./api')>(), requestSchemaEdit, requestSchemaChat, deleteModelOperation, listModelOperations }))
const initial: SchemaRevision = {
  extractionSchemaId: 'schema-1', schemaRevisionId: 'revision-1', revisionNumber: 1,
  origin: 'researcher-edit', createdAt: '2026-11-10T00:00:00.000Z', stabilisedAt: null,
  recordScope: 'document', recordDescription: 'One record.', schemaNodes: [{ id: 'title', name: 'title', type: 'string' }],
}
const proposal: SchemaEditResponse = { status: 'proposed', fields: { title: { name: 'heading', type: 'string', removed: false } }, additions: [], issues: [] }
const controllers: SchemaEditorController[] = []
function setup(sourceRepresentationId?: string) {
  const schema = createSchemaEditorController(durableSchemaPersistence({
    projectContextId: 'project-1', initial, debounceMs: 60_000,
    append: async (_schema, expected, definition) => ({ ...initial, ...definition, schemaRevisionId: `revision-${expected + 1}`, revisionNumber: expected + 1 }),
    initialize: async definition => ({ ...initial, ...definition }),
    listRevisions: async () => [], getRevision: async () => initial,
  }), { initialDraft: initial, initialExtractableRevisionId: initial.schemaRevisionId })
  controllers.push(schema)
  const hook = renderHook(() => useSchemaChat({ schema, sourceRepresentationId }))
  return { schema, hook }
}
afterEach(() => { cleanup(); for (const schema of controllers.splice(0)) schema.dispose(); vi.clearAllMocks() })

it.each(['field', 'description'] as const)('refuses a late model response after an accepted %s edit', async kind => {
  const response = Promise.withResolvers<SchemaEditResponse>()
  requestSchemaEdit.mockReturnValueOnce(response.promise)
  const { schema, hook } = setup()
  let sending!: Promise<void>
  await act(async () => { sending = hook.result.current.send('Rename title') })
  await waitFor(() => expect(requestSchemaEdit).toHaveBeenCalledOnce())
  act(() => {
    if (kind === 'field') schema.commit(nodes => nodes.map(node => ({ ...node, name: 'researcher_title' })), 'edit')
    else {
      const base = schema.snapshot().draft!
      schema.beginInput('description', 'Researcher description.', recordDescription => ({ ...base, recordDescription })).save()
    }
  })
  await act(async () => { response.resolve(proposal); await sending })
  expect(hook.result.current.proposalReview.pending).toBeNull()
  expect(hook.result.current.messages).toContainEqual({ role: 'assistant', text: 'Template changed while the request was running. Send the request again.' })
  if (kind === 'field') expect(schema.snapshot().draft?.schemaNodes[0].name).toBe('researcher_title')
  else expect(schema.snapshot().draft?.recordDescription).toBe('Researcher description.')
})

it('proposes a template change for a request to change results as the assistant\'s, directly, and offers to run with it', async () => {
  requestSchemaEdit.mockResolvedValueOnce(proposal)
  const { hook } = setup()
  const history = [{ role: 'user' as const, text: 'Call the title a heading in every record' }]
  await act(() => hook.result.current.proposeTemplateChange('Rename the field "title" to "heading".', history))
  const call = requestSchemaEdit.mock.calls[0]!
  expect(call[1]).toBe('Rename the field "title" to "heading".')
  expect(call[4]).toEqual(history)
  expect(call[6]).toBe(true)
  expect(hook.result.current.messages).toContainEqual({ role: 'assistant', text: 'This needs a change to the template: Rename the field "title" to "heading".' })
  expect(hook.result.current.messages.some(message => message.role === 'user')).toBe(false)
  expect(hook.result.current.proposalReruns).toBe(true)
  expect(hook.result.current.input).toBe('')
  // A proposal the researcher asked for themselves runs nothing on its own.
  act(() => hook.result.current.discard())
  requestSchemaEdit.mockResolvedValueOnce(proposal)
  await act(() => hook.result.current.send('Rename title to heading'))
  expect(requestSchemaEdit.mock.calls[1]![6]).toBe(false)
  expect(hook.result.current.proposalReview.pending).not.toBeNull()
  expect(hook.result.current.proposalReruns).toBe(false)
})

it('says so when the template change leaves the template as it is', async () => {
  requestSchemaEdit.mockResolvedValueOnce({ status: 'proposed', fields: {}, additions: [], issues: [] })
  const { hook } = setup()
  await act(() => hook.result.current.proposeTemplateChange('Keep the title.', []))
  expect(hook.result.current.messages.at(-1)).toEqual({ role: 'assistant', text: 'The template already covers this. To extract again, use the step below.' })
  expect(hook.result.current.proposalReruns).toBe(false)
})

it('each model request has its own operation identity', async () => {
  requestSchemaEdit.mockResolvedValue({ status: 'refused', message: 'No change.' })
  const { hook } = setup()
  await act(() => hook.result.current.send('First request'))
  await act(() => hook.result.current.send('Second request'))
  const ids = requestSchemaEdit.mock.calls.map(call => call[3])
  expect(ids).toHaveLength(2)
  expect(new Set(ids).size).toBe(2)
  for (const id of ids) expect(id).toMatch(/^[0-9a-f-]{36}$/)
})

it.each(['cancel', 'unmount'] as const)('aborts a model request on %s, with server cancellation only for an explicit Stop', async action => {
  let signal!: AbortSignal
  requestSchemaEdit.mockImplementationOnce((_context, _instruction, requestSignal: AbortSignal) => {
    signal = requestSignal
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))))
  })
  const { hook } = setup()
  let sending!: Promise<void>
  await act(async () => { sending = hook.result.current.send('Rename title') })
  await waitFor(() => expect(requestSchemaEdit).toHaveBeenCalledOnce())
  await act(async () => {
    if (action === 'cancel') hook.result.current.cancel()
    else hook.unmount()
    await sending
  })
  expect(signal.aborted).toBe(true)
  if (action === 'cancel') {
    expect(deleteModelOperation).toHaveBeenCalledWith(`edit:${requestSchemaEdit.mock.calls[0][3]}`, { stopOnly: true })
    expect(hook.result.current.input).toBe('Rename title')
  } else expect(deleteModelOperation).not.toHaveBeenCalled()
})

it('answers a message that only declines with the chat box, proposing nothing', async () => {
  requestSchemaEdit.mockResolvedValueOnce({ status: 'declined' })
  const { hook } = setup()
  await act(() => hook.result.current.send('No thanks'))
  expect(hook.result.current.proposalReview.pending).toBeNull()
  expect(hook.result.current.messages.slice(-2)).toEqual([{ role: 'user', text: 'No thanks' }, { role: 'assistant', text: NO_ACTION_REPLY }])
})

const offer: ChatOffer = {
  card: { key: 'generate:0', title: 'Generate template', question: 'Suggest a template from a.pdf?', options: [{ action: 'generate', label: 'Generate template', tone: 'positive' }] },
  picked: [],
}

it('before the first schema, a template asked for is the page\'s, with what it should hold kept for generation', async () => {
  requestSchemaChat.mockResolvedValueOnce({ kind: 'requested', action: 'generate', focus: 'the dates' })
  const { hook } = setup('representation-1')
  await act(() => hook.result.current.ask('give me a template of the dates', offer))
  expect(requestSchemaChat.mock.calls[0]![5]).toBe('Generate template: Suggest a template from a.pdf?')
  expect(hook.result.current.instructions.items).toMatchObject([{ text: 'the dates' }])
  expect(hook.result.current.heard).toMatchObject({ action: 'generate', offer })
})

it('before the first schema, a request to extract says there is no template yet and leads to generating one', async () => {
  requestSchemaChat.mockResolvedValueOnce({ kind: 'requested', action: 'extract', focus: null })
  const { hook } = setup('representation-1')
  await act(() => hook.result.current.ask('extract everything'))
  expect(hook.result.current.instructions.items).toEqual([])
  expect(hook.result.current.messages.slice(-2)).toEqual([{ role: 'user', text: 'extract everything' }, { role: 'assistant', text: NO_TEMPLATE_REPLY }])
  expect(hook.result.current.heard).toMatchObject({ action: 'generate', offer: null })
})

it('a yes is the page\'s to carry out beside the step it was sent with, and the model reads the steps answered', async () => {
  requestSchemaEdit.mockResolvedValueOnce({ status: 'requested', action: 'confirm', focus: null })
  const { hook } = setup()
  act(() => hook.result.current.appendStep('Template ready', 'View template'))
  await act(() => hook.result.current.send('yes', offer))
  expect(requestSchemaEdit.mock.calls[0]![4]).toContainEqual({ role: 'note', text: 'The researcher chose “View template” at the step “Template ready”.' })
  expect(requestSchemaEdit.mock.calls[0]![5]).toBe('Generate template: Suggest a template from a.pdf?')
  expect(hook.result.current.proposalReview.pending).toBeNull()
  expect(hook.result.current.heard).toMatchObject({ action: 'confirm', offer })
  act(() => hook.result.current.clearHeard())
  expect(hook.result.current.heard).toBeNull()
})

it('a change to particular results is the page\'s, with the message and the conversation before it (ADR 0035)', async () => {
  requestSchemaEdit.mockResolvedValueOnce({ status: 'requested', action: 'correct', focus: null })
  const { hook } = setup()
  act(() => hook.result.current.appendMessage('Saved the results.'))
  await act(() => hook.result.current.send('The year of record 3 is 1854'))
  expect(hook.result.current.proposalReview.pending).toBeNull()
  expect(hook.result.current.heard).toMatchObject({
    action: 'correct', offer: null,
    said: { message: 'The year of record 3 is 1854', history: [{ role: 'assistant', text: 'Saved the results.' }] },
  })
  expect(hook.result.current.messages.at(-1)).toEqual({ role: 'user', text: 'The year of record 3 is 1854' })
})

it('before the first schema, a change to results says there are none yet and is carried no further', async () => {
  requestSchemaChat.mockResolvedValueOnce({ kind: 'requested', action: 'correct', focus: null })
  const { hook } = setup('representation-1')
  await act(() => hook.result.current.ask('the year of record 3 is 1854'))
  expect(hook.result.current.instructions.items).toEqual([])
  expect(hook.result.current.messages.slice(-2)).toEqual([{ role: 'user', text: 'the year of record 3 is 1854' }, { role: 'assistant', text: NO_TEMPLATE_RESULTS_REPLY }])
  expect(hook.result.current.heard).toBeNull()
})

it('before the first schema, a message that only declines is answered and never kept for generation', async () => {
  requestSchemaChat.mockResolvedValueOnce({ kind: 'none' })
  const { hook } = setup('representation-1')
  await act(() => hook.result.current.ask('not now'))
  expect(requestSchemaChat).toHaveBeenCalledOnce()
  expect(hook.result.current.instructions.items).toEqual([])
  expect(hook.result.current.messages.slice(-2)).toEqual([{ role: 'user', text: 'not now' }, { role: 'assistant', text: NO_ACTION_REPLY }])
})

it('never persists rejected API keys into projectChat or transcript history when send or ask fails', async () => {
  const secretKey = 'sk-live-super-secret-key-987654'
  const appended: Array<{ id: string; entry: unknown }> = []
  const editMock = vi.fn<SchemaChatTransport['edit']>()
    .mockRejectedValueOnce(Object.assign(new Error('Remove the API key from your message before sending.'), { code: 'secret_in_message' }))
    .mockResolvedValueOnce({ status: 'answered', answer: 'It has two pages.' })
  const chatMock = vi.fn<SchemaChatTransport['chat']>()
    .mockRejectedValueOnce(Object.assign(new Error('Remove the API key from your message before sending.'), { code: 'secret_in_message' }))

  const transport: SchemaChatTransport = {
    chat: chatMock,
    edit: editMock,
    cancelOperation: vi.fn(async () => {}),
    disableRecovery: true,
    projectChat: {
      list: vi.fn(async () => []),
      append: vi.fn(async (_projectId, entries) => { appended.push(...entries) }),
      clear: vi.fn(async () => {}),
    },
  }

  const schema = createSchemaEditorController(durableSchemaPersistence({
    projectContextId: 'project-1', initial, debounceMs: 60_000,
    append: async (_schema, expected, definition) => ({ ...initial, ...definition, schemaRevisionId: `revision-${expected + 1}`, revisionNumber: expected + 1 }),
    initialize: async definition => ({ ...initial, ...definition }),
    listRevisions: async () => [], getRevision: async () => initial,
  }), { initialDraft: initial, initialExtractableRevisionId: initial.schemaRevisionId })
  controllers.push(schema)

  const hook = renderHook(() => useSchemaChat({
    schema,
    sourceRepresentationId: 'representation-1',
    scope: { projectContextId: 'project-1', sourceDocumentId: 'doc-1', name: 'a.pdf' },
    transport,
  }))
  await waitFor(() => expect(transport.projectChat!.list).toHaveBeenCalledOnce())

  // 1. Post-schema send() containing an API key is rejected: MUST NOT enter projectChat or messages.
  await act(() => hook.result.current.send(`My key is ${secretKey}`))
  expect(appended).toEqual([])
  expect(JSON.stringify(hook.result.current.messages)).not.toContain(secretKey)
  expect(hook.result.current.input).toBe('')
  expect(hook.result.current.messages.at(-1)).toEqual({
    role: 'assistant',
    text: 'Error: Remove the API key from your message before sending.',
  })

  // 2. Subsequent valid send() MUST NOT include the rejected secret in history and MUST still persist its document turn.
  await act(() => hook.result.current.send('How many pages?'))
  expect(JSON.stringify(editMock.mock.calls[1]![4])).not.toContain(secretKey)
  await waitFor(() => expect(appended.length).toBeGreaterThanOrEqual(3))
  expect(JSON.stringify(appended)).not.toContain(secretKey)
  expect(appended.map(item => item.entry)).toEqual([
    { kind: 'document', sourceDocumentId: 'doc-1', name: 'a.pdf' },
    { kind: 'message', role: 'user', text: 'How many pages?' },
    { kind: 'message', role: 'assistant', text: 'It has two pages.' },
  ])

  // 3. Pre-schema ask() rejected for secret_in_message MUST NOT persist or retain the key in draft/instructions.
  await act(() => hook.result.current.ask(`Use ${secretKey} please`))
  expect(hook.result.current.instructions.items).toEqual([])
  expect(hook.result.current.instructions.draft).toBe('')
  expect(hook.result.current.askError).toContain('Remove the API key from your message before sending.')
  expect(JSON.stringify(appended)).not.toContain(secretKey)
})

it('preserves ordinary failed messages in the conversation and projectChat for retry (ADR 0028)', async () => {
  const appended: Array<{ id: string; entry: unknown }> = []
  const editMock = vi.fn<SchemaChatTransport['edit']>()
    .mockRejectedValueOnce(new Error('Provider temporarily unavailable'))
  const transport: SchemaChatTransport = {
    chat: vi.fn(),
    edit: editMock,
    cancelOperation: vi.fn(async () => {}),
    disableRecovery: true,
    projectChat: {
      list: vi.fn(async () => []),
      append: vi.fn(async (_projectId, entries) => { appended.push(...entries) }),
      clear: vi.fn(async () => {}),
    },
  }
  const schema = createSchemaEditorController(durableSchemaPersistence({
    projectContextId: 'project-1', initial, debounceMs: 60_000,
    append: async (_schema, expected, definition) => ({ ...initial, ...definition, schemaRevisionId: `revision-${expected + 1}`, revisionNumber: expected + 1 }),
    initialize: async definition => ({ ...initial, ...definition }),
    listRevisions: async () => [], getRevision: async () => initial,
  }), { initialDraft: initial, initialExtractableRevisionId: initial.schemaRevisionId })
  controllers.push(schema)

  const hook = renderHook(() => useSchemaChat({
    schema,
    sourceRepresentationId: 'representation-1',
    scope: { projectContextId: 'project-1', sourceDocumentId: 'doc-1', name: 'a.pdf' },
    transport,
  }))
  await waitFor(() => expect(transport.projectChat!.list).toHaveBeenCalledOnce())

  await act(() => hook.result.current.send('Add a nested provenance field with date and archive reference'))
  expect(hook.result.current.messages.slice(-2)).toEqual([
    { role: 'user', text: 'Add a nested provenance field with date and archive reference' },
    { role: 'assistant', text: 'Error: Provider temporarily unavailable' },
  ])
  await waitFor(() => expect(appended.length).toBeGreaterThanOrEqual(3))
  expect(appended.map(item => item.entry)).toEqual([
    { kind: 'document', sourceDocumentId: 'doc-1', name: 'a.pdf' },
    { kind: 'message', role: 'user', text: 'Add a nested provenance field with date and archive reference' },
    { kind: 'message', role: 'assistant', text: 'Error: Provider temporarily unavailable' },
  ])
})

it('does not route a correction or extract request onto PDF B when switching documents during intent classification', async () => {
  const deferredCorrect = Promise.withResolvers<SchemaEditResponse>()
  const deferredExtract = Promise.withResolvers<SchemaEditResponse>()
  requestSchemaEdit
    .mockReturnValueOnce(deferredCorrect.promise)
    .mockReturnValueOnce(deferredExtract.promise)

  const schema = createSchemaEditorController(durableSchemaPersistence({
    projectContextId: 'project-1', initial, debounceMs: 60_000,
    append: async (_schema, expected, definition) => ({ ...initial, ...definition, schemaRevisionId: `revision-${expected + 1}`, revisionNumber: expected + 1 }),
    initialize: async definition => ({ ...initial, ...definition }),
    listRevisions: async () => [], getRevision: async () => initial,
  }), { initialDraft: initial, initialExtractableRevisionId: initial.schemaRevisionId })
  controllers.push(schema)

  const hook = renderHook(
    (props: { repId: string; docId: string; name: string }) =>
      useSchemaChat({
        schema,
        sourceRepresentationId: props.repId,
        scope: { projectContextId: 'project-1', sourceDocumentId: props.docId, name: props.name },
      }),
    { initialProps: { repId: 'rep-A', docId: 'doc-A', name: 'a.pdf' } },
  )

  // 1. Send correction request on PDF A, switch to PDF B before classification returns.
  let sendingCorrect!: Promise<void>
  await act(async () => { sendingCorrect = hook.result.current.send('The year of record 1 is 1854') })
  await waitFor(() => expect(requestSchemaEdit).toHaveBeenCalledTimes(1))
  hook.rerender({ repId: 'rep-B', docId: 'doc-B', name: 'b.pdf' })
  await act(async () => {
    deferredCorrect.resolve({ status: 'requested', action: 'correct', focus: null })
    await sendingCorrect
  })
  expect(hook.result.current.heard).toBeNull()
  expect(hook.result.current.messages.at(-1)?.role).toBe('assistant')

  // 2. Send extract request on PDF B, switch back to PDF A before classification returns.
  let sendingExtract!: Promise<void>
  await act(async () => { sendingExtract = hook.result.current.send('Extract this document') })
  await waitFor(() => expect(requestSchemaEdit).toHaveBeenCalledTimes(2))
  hook.rerender({ repId: 'rep-A', docId: 'doc-A', name: 'a.pdf' })
  await act(async () => {
    deferredExtract.resolve({ status: 'requested', action: 'extract', focus: null })
    await sendingExtract
  })
  expect(hook.result.current.extractRequest).toBeNull()
})

it('drops a rejected secret instruction from Regenerate drawer and never persists it even after later writes', async () => {
  const secretKey = 'sk-drawer-secret-key-999'
  let rejectSecret = true
  const persisted: Array<{ id: string; entry: unknown }> = []
  const transport: SchemaChatTransport = {
    chat: vi.fn(),
    edit: vi.fn(),
    cancelOperation: vi.fn(async () => {}),
    disableRecovery: true,
    projectChat: {
      list: vi.fn(async () => []),
      append: vi.fn(async (_projectId, entries) => {
        for (const item of entries) {
          if (rejectSecret && JSON.stringify(item.entry).includes(secretKey)) {
            throw Object.assign(new Error('Remove the API key from your message before sending.'), {
              code: 'secret_in_message',
              rejectedId: item.id,
            })
          }
          persisted.push(item)
        }
      }),
      clear: vi.fn(async () => {}),
    },
  }
  const schema = createSchemaEditorController(durableSchemaPersistence({
    projectContextId: 'project-1', initial, debounceMs: 60_000,
    append: async (_schema, expected, definition) => ({ ...initial, ...definition, schemaRevisionId: `revision-${expected + 1}`, revisionNumber: expected + 1 }),
    initialize: async definition => ({ ...initial, ...definition }),
    listRevisions: async () => [], getRevision: async () => initial,
  }), { initialDraft: initial, initialExtractableRevisionId: initial.schemaRevisionId })
  controllers.push(schema)

  const hook = renderHook(() => useSchemaChat({
    schema,
    sourceRepresentationId: 'representation-1',
    scope: { projectContextId: 'project-1', sourceDocumentId: 'doc-1', name: 'a.pdf' },
    transport,
  }))
  await waitFor(() => expect(transport.projectChat!.list).toHaveBeenCalledOnce())

  // Simulate Regenerate instructions drawer adding a secret directly.
  act(() => {
    hook.result.current.instructions.setDraft(`Focus using ${secretKey}`)
  })
  act(() => {
    hook.result.current.instructions.send()
  })

  await waitFor(() => expect(hook.result.current.askError).toContain('Remove the API key'))
  expect(hook.result.current.instructions.items).toEqual([])
  expect(hook.result.current.messages.some(m => m.role === 'instruction')).toBe(false)
  expect(JSON.stringify(persisted)).not.toContain(secretKey)

  // After forgetting the connection (relaxing screening), adding a normal instruction MUST NOT persist the old secret.
  rejectSecret = false
  act(() => {
    hook.result.current.instructions.add('Focus on archival dates')
  })
  await waitFor(() => expect(persisted.some(item => JSON.stringify(item.entry).includes('archival dates'))).toBe(true))
  expect(JSON.stringify(persisted)).not.toContain(secretKey)
})

it('aborts edit if document switches during awaited autosave and attributes mid-flight answers to the origin document (MEDIUM #12)', async () => {
  const flushDeferred = Promise.withResolvers<typeof initial>()
  const answerDeferred = Promise.withResolvers<SchemaEditResponse>()
  const askDeferred = Promise.withResolvers<{ kind: 'answer'; answer: string }>()
  const editMock = vi.fn<SchemaChatTransport['edit']>(() => answerDeferred.promise)
  const chatMock = vi.fn<SchemaChatTransport['chat']>(() => askDeferred.promise)
  const appended: Array<{ id: string; entry: unknown }> = []
  const transport: SchemaChatTransport = {
    chat: chatMock,
    edit: editMock,
    cancelOperation: vi.fn(async () => {}),
    disableRecovery: true,
    projectChat: {
      list: vi.fn(async () => []),
      append: vi.fn(async (_projectId, entries) => { appended.push(...entries) }),
      clear: vi.fn(async () => {}),
    },
  }

  let flushCount = 0
  const schema = createSchemaEditorController(durableSchemaPersistence({
    projectContextId: 'project-1', initial, debounceMs: 60_000,
    append: async (_schema, expected, definition) => {
      flushCount += 1
      if (flushCount === 1) return flushDeferred.promise
      return { ...initial, ...definition, schemaRevisionId: `revision-${expected + 1}`, revisionNumber: expected + 1 }
    },
    initialize: async definition => ({ ...initial, ...definition }),
    listRevisions: async () => [], getRevision: async () => initial,
  }), { initialDraft: initial, initialExtractableRevisionId: initial.schemaRevisionId })
  controllers.push(schema)

  const hook = renderHook(
    (props: { repId: string; docId: string; name: string }) =>
      useSchemaChat({
        schema,
        sourceRepresentationId: props.repId,
        scope: { projectContextId: 'project-1', sourceDocumentId: props.docId, name: props.name },
        transport,
      }),
    { initialProps: { repId: 'rep-A', docId: 'doc-A', name: 'a.pdf' } },
  )
  await waitFor(() => expect(transport.projectChat!.list).toHaveBeenCalledOnce())

  // 1. Dirty draft starts autosave flush during send() on doc A; switch to doc B before flush completes -> MUST NOT send edit with B's context.
  act(() => {
    schema.commit(nodes => [...nodes, { id: 'note', name: 'note', type: 'string' }], 'Add note')
  })
  let sendingDuringFlush!: Promise<void>
  await act(async () => { sendingDuringFlush = hook.result.current.send('Question during flush on A') })
  hook.rerender({ repId: 'rep-B', docId: 'doc-B', name: 'b.pdf' })
  await act(async () => {
    flushDeferred.resolve({
      ...initial,
      schemaNodes: [...initial.schemaNodes, { id: 'note', name: 'note', type: 'string' }],
      schemaRevisionId: 'revision-2',
      revisionNumber: 2,
    })
    await sendingDuringFlush
  })
  expect(editMock).not.toHaveBeenCalled()
  // Notice attributed to doc A, NOT doc B.
  expect(hook.result.current.messages.some(m => m.role === 'document' && m.sourceDocumentId === 'doc-B')).toBe(false)

  // 2. Ordinary answered reply on doc B after switching back to doc A MUST stay under doc B (no doc-A header before B's answer).
  let sendingOnB!: Promise<void>
  await act(async () => { sendingOnB = hook.result.current.send('What is B about?') })
  await waitFor(() => expect(editMock).toHaveBeenCalledOnce())
  hook.rerender({ repId: 'rep-A', docId: 'doc-A', name: 'a.pdf' })
  await act(async () => {
    answerDeferred.resolve({ status: 'answered', answer: 'B is a ledger.' })
    await sendingOnB
  })
  const bQuestionIdx = hook.result.current.messages.findIndex(m => m.role === 'user' && m.text === 'What is B about?')
  const bAnswerIdx = hook.result.current.messages.findIndex(m => m.role === 'assistant' && m.text === 'B is a ledger.')
  expect(bQuestionIdx).toBeGreaterThan(-1)
  expect(bAnswerIdx).toBe(bQuestionIdx + 1)

  // 3. Pre-schema ask() answer on doc A after switching to doc B MUST stay attributed to doc A (not insert doc-B turn).
  let askingOnA!: Promise<void>
  await act(async () => { askingOnA = hook.result.current.ask('Who signed A?') })
  await waitFor(() => expect(chatMock).toHaveBeenCalledOnce())
  hook.rerender({ repId: 'rep-B', docId: 'doc-B', name: 'b.pdf' })
  await act(async () => {
    askDeferred.resolve({ kind: 'answer', answer: 'Signed by Alice.' })
    await askingOnA
  })
  const lastTwo = hook.result.current.messages.slice(-2)
  expect(lastTwo[0]).toEqual({ role: 'document', sourceDocumentId: 'doc-A', name: 'a.pdf' })
  expect(lastTwo[1]?.role).toBe('instruction')
})

it('preserves chronological document turns in pre- and post-template history, retains failed ask() without clobbering newer draft, and respects Stop during autosave (MEDIUM #11, #12, #13)', async () => {
  const appended: Array<{ id: string; entry: unknown }> = []
  const chatMock = vi.fn<SchemaChatTransport['chat']>()
    .mockResolvedValueOnce({ kind: 'answer', answer: 'Document A lists 4 letters.' })
    .mockResolvedValueOnce({ kind: 'answer', answer: 'Document B lists 2 deeds.' })
    .mockRejectedValueOnce(new Error('Provider timed out'))
  const editMock = vi.fn<SchemaChatTransport['edit']>()
    .mockResolvedValueOnce({ status: 'answered', answer: 'Summary across A and B.' })
  const transport: SchemaChatTransport = {
    chat: chatMock,
    edit: editMock,
    cancelOperation: vi.fn(async () => {}),
    disableRecovery: true,
    projectChat: {
      list: vi.fn(async () => []),
      append: vi.fn(async (_projectId, entries) => { appended.push(...entries) }),
      clear: vi.fn(async () => {}),
    },
  }

  const autosaveDeferred = Promise.withResolvers<typeof initial>()
  let appendCount = 0
  const schema = createSchemaEditorController(durableSchemaPersistence({
    projectContextId: 'project-1', initial, debounceMs: 60_000,
    append: async (_schema, expected, definition) => {
      appendCount += 1
      if (appendCount === 1) return autosaveDeferred.promise
      return { ...initial, ...definition, schemaRevisionId: `revision-${expected + 1}`, revisionNumber: expected + 1 }
    },
    initialize: async definition => ({ ...initial, ...definition }),
    listRevisions: async () => [], getRevision: async () => initial,
  }), { initialDraft: initial, initialExtractableRevisionId: initial.schemaRevisionId })
  controllers.push(schema)

  const hook = renderHook(
    (props: { repId: string; docId: string; name: string }) =>
      useSchemaChat({
        schema,
        sourceRepresentationId: props.repId,
        scope: { projectContextId: 'project-1', sourceDocumentId: props.docId, name: props.name },
        transport,
      }),
    { initialProps: { repId: 'rep-A', docId: 'doc-A', name: 'a.pdf' } },
  )
  await waitFor(() => expect(transport.projectChat!.list).toHaveBeenCalledOnce())

  // MEDIUM #11: Ask on doc A, switch to doc B, ask follow-up -> model receives doc A note -> Q1/A1 -> doc B note chronologically.
  await act(() => hook.result.current.ask('How many letters in A?'))
  hook.rerender({ repId: 'rep-B', docId: 'doc-B', name: 'b.pdf' })
  await act(() => hook.result.current.ask('How many deeds in B?'))
  expect(chatMock.mock.calls[1]![4]).toEqual([
    { role: 'note', text: 'The researcher turned to the Source Document “a.pdf”.' },
    { role: 'user', text: 'How many letters in A?' },
    { role: 'assistant', text: 'Document A lists 4 letters.' },
    { role: 'note', text: 'The researcher turned to the Source Document “b.pdf”.' },
  ])

  // Post-template send() preserves exact chronological placement of doc turns + instructions.
  await act(() => hook.result.current.send('Compare both documents'))
  expect(editMock.mock.calls[0]![4]).toEqual([
    { role: 'note', text: 'The researcher turned to the Source Document “a.pdf”.' },
    { role: 'user', text: 'How many letters in A?' },
    { role: 'assistant', text: 'Document A lists 4 letters.' },
    { role: 'note', text: 'The researcher turned to the Source Document “b.pdf”.' },
    { role: 'user', text: 'How many deeds in B?' },
    { role: 'assistant', text: 'Document B lists 2 deeds.' },
  ])

  // MEDIUM #12: Failed pre-template ask() retains message + error in transcript & projectChat without clobbering newer composer input.
  const pendingAskDeferred = Promise.withResolvers<never>()
  chatMock.mockImplementationOnce(() => pendingAskDeferred.promise)
  // Consume the 3rd mock (timeout) via a controlled deferred so we can type newer text while it is in flight.
  let failingAsk!: Promise<void>
  act(() => { failingAsk = hook.result.current.ask('Original failing question') })
  act(() => { hook.result.current.instructions.setDraft('Newer draft typed while waiting') })
  await act(async () => {
    await failingAsk
  })
  expect(hook.result.current.instructions.draft).toBe('Newer draft typed while waiting')
  expect(hook.result.current.messages.slice(-2)).toEqual([
    { role: 'user', text: 'Original failing question' },
    { role: 'assistant', text: 'Error: Provider timed out' },
  ])
  await waitFor(() => expect(appended.some(item => JSON.stringify(item.entry).includes('Original failing question'))).toBe(true))

  // MEDIUM #13: Pressing Stop while requestModelEdit() is awaiting autosave withdraws message even when autosave subsequently fails.
  act(() => {
    schema.commit(nodes => [...nodes, { id: 'extra', name: 'extra', type: 'string' }], 'Edit during stop test')
  })
  const appendedCountBefore = appended.length
  let stoppedSend!: Promise<void>
  act(() => { stoppedSend = hook.result.current.send('Withdrawn during autosave') })
  act(() => { hook.result.current.cancel() })
  await act(async () => {
    autosaveDeferred.reject(new Error('Autosave failed after Stop'))
    await stoppedSend
  })
  expect(hook.result.current.input).toBe('Withdrawn during autosave')
  expect(hook.result.current.messages.some(m => m.role === 'user' && m.text === 'Withdrawn during autosave')).toBe(false)
  expect(JSON.stringify(appended.slice(appendedCountBefore))).not.toContain('Withdrawn during autosave')
})

it('suppresses proposalReruns when switching to a different PDF after a correction-triggered template proposal (Round 5 HIGH #4)', async () => {
  const initial: SchemaRevision = {
    schemaRevisionId: 'rev-1',
    extractionSchemaId: 'schema-1',
    revisionNumber: 1,
    origin: 'researcher-edit',
    createdAt: '2026-11-10T00:00:00.000Z',
    recordDescription: 'Letters',
    recordScope: 'records',
    schemaNodes: [{ id: 'sender', name: 'sender', type: 'string' }],
    stabilisedAt: null,
  }
  const editMock = vi.fn(async () => ({
    status: 'proposed' as const,
    fields: { sender: { name: 'author', type: 'string' as const, removed: false } },
    additions: [],
    issues: [],
  }))
  const transport: SchemaChatTransport = {
    chat: vi.fn(async () => ({ kind: 'answer' as const, answer: 'ok' })),
    edit: editMock,
    cancelOperation: vi.fn(async () => {}),
    disableRecovery: true,
  }
  const schema = createSchemaEditorController(durableSchemaPersistence({
    projectContextId: 'project-1',
    initial,
    debounceMs: 0,
    append: async (_schema, expected, def) => ({
      ...initial,
      ...def,
      schemaRevisionId: `rev-${expected + 1}`,
      revisionNumber: expected + 1,
    }),
    initialize: async def => ({ ...initial, ...def }),
    listRevisions: async () => [],
    getRevision: async () => initial,
  }), { initialDraft: initial, initialExtractableRevisionId: initial.schemaRevisionId })
  controllers.push(schema)

  const hook = renderHook(
    (props: { repId: string; docId: string; name: string }) =>
      useSchemaChat({
        schema,
        sourceRepresentationId: props.repId,
        scope: { projectContextId: 'project-1', sourceDocumentId: props.docId, name: props.name },
        transport,
      }),
    { initialProps: { repId: 'rep-A', docId: 'doc-A', name: 'a.pdf' } },
  )

  // Correction on PDF A triggers a direct template proposal -> proposalReruns is true on PDF A.
  await act(() => hook.result.current.proposeTemplateChange('Add field "parish" (text).', []))
  expect(hook.result.current.proposalReview.pending).not.toBeNull()
  expect(hook.result.current.proposalReruns).toBe(true)

  // Switch to PDF B in the same project -> proposal stays reviewable, but proposalReruns is suppressed so B is never rerun.
  hook.rerender({ repId: 'rep-B', docId: 'doc-B', name: 'b.pdf' })
  expect(hook.result.current.proposalReview.pending).not.toBeNull()
  expect(hook.result.current.proposalReruns).toBe(false)

  // Switching back to PDF A restores proposalReruns.
  hook.rerender({ repId: 'rep-A', docId: 'doc-A', name: 'a.pdf' })
  expect(hook.result.current.proposalReruns).toBe(true)
})

it('prepends PDF A document marker before persisting A question when researcher switched to PDF B and persisted a step mid-flight (Round 9 MEDIUM #7)', async () => {
  const initial: SchemaRevision = {
    schemaRevisionId: 'rev-1',
    extractionSchemaId: 'schema-1',
    revisionNumber: 1,
    origin: 'researcher-edit',
    createdAt: '2026-11-10T00:00:00.000Z',
    recordDescription: 'Letters',
    recordScope: 'records',
    schemaNodes: [{ id: 'sender', name: 'sender', type: 'string' }],
    stabilisedAt: null,
  }
  const persistedEntries: import('../shared/projectChat.contract').ProjectChatEntry[] = []
  const answerGate = Promise.withResolvers<{ status: 'answered'; answer: string }>()
  const transport: SchemaChatTransport = {
    chat: vi.fn(async () => ({ kind: 'answer' as const, answer: 'ok' })),
    edit: vi.fn(async () => answerGate.promise),
    cancelOperation: vi.fn(async () => {}),
    disableRecovery: true,
    projectChat: {
      list: vi.fn(async () => [
        { id: '00000000-0000-4000-8000-000000000001', entry: { kind: 'document' as const, sourceDocumentId: 'doc-A', name: 'a.pdf' } },
        { id: '00000000-0000-4000-8000-000000000002', entry: { kind: 'message' as const, role: 'user' as const, text: 'Earlier A turn' } },
      ]),
      append: vi.fn(async (_projectId: string, entries: readonly { id: string; entry: import('../shared/projectChat.contract').ProjectChatEntry }[]) => {
        persistedEntries.push(...entries.map(item => item.entry))
      }),
      clear: vi.fn(async () => {}),
    },
  }
  const schema = createSchemaEditorController(durableSchemaPersistence({
    projectContextId: 'project-1',
    initial,
    debounceMs: 0,
    append: async (_schema, expected, def) => ({
      ...initial,
      ...def,
      schemaRevisionId: `rev-${expected + 1}`,
      revisionNumber: expected + 1,
    }),
    initialize: async def => ({ ...initial, ...def }),
    listRevisions: async () => [],
    getRevision: async () => initial,
  }), { initialDraft: initial, initialExtractableRevisionId: initial.schemaRevisionId })
  controllers.push(schema)

  const hook = renderHook(
    (props: { repId: string; docId: string; name: string }) =>
      useSchemaChat({
        schema,
        sourceRepresentationId: props.repId,
        scope: { projectContextId: 'project-1', sourceDocumentId: props.docId, name: props.name },
        transport,
      }),
    { initialProps: { repId: 'rep-A', docId: 'doc-A', name: 'a.pdf' } },
  )
  await waitFor(() => expect(hook.result.current.messages).toHaveLength(2))

  // 1. Send a question while continuing conversation on PDF A (no redundant A marker emitted at send time).
  let sending!: Promise<void>
  act(() => { sending = hook.result.current.send('Question about A') })
  await waitFor(() => expect(transport.edit).toHaveBeenCalledOnce())

  // 2. Switch to PDF B before the answer arrives and persist a workflow step on B.
  hook.rerender({ repId: 'rep-B', docId: 'doc-B', name: 'b.pdf' })
  act(() => { hook.result.current.appendStep('Extraction', 'Pause') })
  await waitFor(() => expect(persistedEntries).toHaveLength(2))
  expect(persistedEntries).toEqual([
    { kind: 'document', sourceDocumentId: 'doc-B', name: 'b.pdf' },
    { kind: 'step', title: 'Extraction', choice: 'Pause' },
  ])

  // 3. Answer for PDF A arrives -> MUST prepend a fresh doc-A marker BEFORE A's question
  //    (with no duplicate doc-A marker before A's answer) so reopening attributes BOTH Q & A to PDF A!
  await act(async () => {
    answerGate.resolve({ status: 'answered', answer: 'Answer about A' })
    await sending
    await hook.result.current.flush?.()
  })

  expect(persistedEntries).toEqual([
    { kind: 'document', sourceDocumentId: 'doc-B', name: 'b.pdf' },
    { kind: 'step', title: 'Extraction', choice: 'Pause' },
    { kind: 'document', sourceDocumentId: 'doc-A', name: 'a.pdf' },
    { kind: 'message', role: 'user', text: 'Question about A' },
    { kind: 'message', role: 'assistant', text: 'Answer about A' },
  ])
})

it('prepends PDF B document marker before discarding a deferred PDF A proposal while viewing PDF B (Round 10 MEDIUM #7)', async () => {
  const initial: SchemaRevision = {
    schemaRevisionId: 'rev-1',
    extractionSchemaId: 'schema-1',
    revisionNumber: 1,
    origin: 'researcher-edit',
    createdAt: '2026-11-10T00:00:00.000Z',
    recordDescription: 'Letters',
    recordScope: 'records',
    schemaNodes: [{ id: 'sender', name: 'sender', type: 'string' }],
    stabilisedAt: null,
  }
  const persistedEntries: import('../shared/projectChat.contract').ProjectChatEntry[] = []
  const proposalGate = Promise.withResolvers<Awaited<ReturnType<SchemaChatTransport['edit']>>>()
  const transport: SchemaChatTransport = {
    chat: vi.fn(async () => ({ kind: 'answer' as const, answer: 'ok' })),
    edit: vi.fn(async () => proposalGate.promise),
    cancelOperation: vi.fn(async () => {}),
    disableRecovery: true,
    projectChat: {
      list: vi.fn(async () => [
        { id: '00000000-0000-4000-8000-000000000011', entry: { kind: 'document' as const, sourceDocumentId: 'doc-A', name: 'a.pdf' } },
        { id: '00000000-0000-4000-8000-000000000012', entry: { kind: 'message' as const, role: 'user' as const, text: 'Earlier on A' } },
      ]),
      append: vi.fn(async (_projectId: string, entries: readonly { id: string; entry: import('../shared/projectChat.contract').ProjectChatEntry }[]) => {
        persistedEntries.push(...entries.map(item => item.entry))
      }),
      clear: vi.fn(async () => {}),
    },
  }
  const schema = createSchemaEditorController(durableSchemaPersistence({
    projectContextId: 'project-1',
    initial,
    debounceMs: 0,
    append: async (_schema, expected, def) => ({
      ...initial,
      ...def,
      schemaRevisionId: `rev-${expected + 1}`,
      revisionNumber: expected + 1,
    }),
    initialize: async def => ({ ...initial, ...def }),
    listRevisions: async () => [],
    getRevision: async () => initial,
  }), { initialDraft: initial, initialExtractableRevisionId: initial.schemaRevisionId })
  controllers.push(schema)

  const hook = renderHook(
    (props: { repId: string; docId: string; name: string }) =>
      useSchemaChat({
        schema,
        sourceRepresentationId: props.repId,
        scope: { projectContextId: 'project-1', sourceDocumentId: props.docId, name: props.name },
        transport,
      }),
    { initialProps: { repId: 'rep-A', docId: 'doc-A', name: 'a.pdf' } },
  )
  await waitFor(() => expect(hook.result.current.messages).toHaveLength(2))

  // 1. Submit an edit on PDF A.
  let sending!: Promise<void>
  act(() => { sending = hook.result.current.send('Add field date') })
  await waitFor(() => expect(transport.edit).toHaveBeenCalledOnce())

  // 2. Switch to PDF B while edit runs and record a workflow step on B.
  hook.rerender({ repId: 'rep-B', docId: 'doc-B', name: 'b.pdf' })
  act(() => { hook.result.current.appendStep('Extraction', 'Pause') })
  await waitFor(() => expect(persistedEntries).toHaveLength(2))

  // 3. A's proposal arrives -> persists [doc-A, user: 'Add field date'] while visible document stays B.
  await act(async () => {
    proposalGate.resolve({
      status: 'proposed',
      fields: { sender: { name: 'author', type: 'string', removed: false } },
      additions: [],
      issues: [],
    })
    await sending
    await hook.result.current.flush?.()
  })
  expect(hook.result.current.proposalReview.pending).not.toBeNull()
  expect(persistedEntries).toEqual([
    { kind: 'document', sourceDocumentId: 'doc-B', name: 'b.pdf' },
    { kind: 'step', title: 'Extraction', choice: 'Pause' },
    { kind: 'document', sourceDocumentId: 'doc-A', name: 'a.pdf' },
    { kind: 'message', role: 'user', text: 'Add field date' },
  ])

  // 4. Discard the proposal while still viewing PDF B -> MUST prepend a fresh doc-B marker
  //    before B's discard step and confirmation (with no duplicate doc-B marker)!
  await act(async () => {
    hook.result.current.appendStep('Template change', 'Discard')
    hook.result.current.discard()
    await hook.result.current.flush?.()
  })

  expect(persistedEntries).toEqual([
    { kind: 'document', sourceDocumentId: 'doc-B', name: 'b.pdf' },
    { kind: 'step', title: 'Extraction', choice: 'Pause' },
    { kind: 'document', sourceDocumentId: 'doc-A', name: 'a.pdf' },
    { kind: 'message', role: 'user', text: 'Add field date' },
    { kind: 'document', sourceDocumentId: 'doc-B', name: 'b.pdf' },
    { kind: 'step', title: 'Template change', choice: 'Discard' },
    { kind: 'message', role: 'assistant', text: 'Okay — discarded, no changes made.' },
  ])
})

it('does not persist following entries under document A or advance attribution when document B marker is rejected (Round 11 #3)', async () => {
  const persistedEntries: import('../shared/projectChat.contract').ProjectChatEntry[] = []
  let rejectLocalMarker = true
  const transport: SchemaChatTransport = {
    chat: vi.fn(async () => ({ kind: 'answer' as const, answer: 'ok' })),
    edit: vi.fn(async () => ({ status: 'proposed' as const, fields: {}, additions: [], issues: [] })),
    cancelOperation: vi.fn(async () => {}),
    disableRecovery: true,
    projectChat: {
      list: vi.fn(async () => [
        { id: '00000000-0000-4000-8000-000000000021', entry: { kind: 'document' as const, sourceDocumentId: 'doc-A', name: 'a.pdf' } },
        { id: '00000000-0000-4000-8000-000000000022', entry: { kind: 'message' as const, role: 'user' as const, text: 'Earlier on A' } },
      ]),
      append: vi.fn(async (_projectId: string, entries: readonly { id: string; entry: import('../shared/projectChat.contract').ProjectChatEntry }[]) => {
        for (const item of entries) {
          if (rejectLocalMarker && item.entry.kind === 'document' && item.entry.name.includes('local')) {
            throw Object.assign(new Error('Remove the API key from your message before sending.'), {
              code: 'secret_in_message',
              rejectedId: item.id,
            })
          }
          persistedEntries.push(item.entry)
        }
      }),
      clear: vi.fn(async () => {}),
    },
  }
  const schema = createSchemaEditorController(durableSchemaPersistence({
    projectContextId: 'project-1',
    initial: null,
    debounceMs: 0,
    append: async () => { throw new Error('unused') },
    initialize: async () => { throw new Error('unused') },
    listRevisions: async () => [],
    getRevision: async () => { throw new Error('unused') },
  }), { initialDraft: null })
  controllers.push(schema)

  const hook = renderHook(
    (props: { repId: string; docId: string; name: string }) =>
      useSchemaChat({
        schema,
        sourceRepresentationId: props.repId,
        scope: { projectContextId: 'project-1', sourceDocumentId: props.docId, name: props.name },
        transport,
      }),
    { initialProps: { repId: 'rep-A', docId: 'doc-A', name: 'a.pdf' } },
  )
  await waitFor(() => expect(hook.result.current.messages).toHaveLength(2))

  // Switch from a.pdf to local.pdf while active credential "local" blocks local.pdf's document marker.
  hook.rerender({ repId: 'rep-B', docId: 'doc-B', name: 'local.pdf' })
  await act(async () => {
    hook.result.current.appendStep('Extraction', 'Pause')
    await hook.result.current.flush?.()
  })

  // The rejected document marker MUST also drop the step depending on it (0 entries leaked under doc-A).
  expect(persistedEntries).toEqual([])
  expect(hook.result.current.askError).toMatch(/API key/i)

  // Once the credential is removed, the next entry on doc-B MUST still prepend a fresh doc-B marker
  // because lastCommittedDoc never optimistically advanced to doc-B.
  rejectLocalMarker = false
  await act(async () => {
    hook.result.current.appendStep('Extraction', 'Resume')
    await hook.result.current.flush?.()
  })
  expect(persistedEntries).toEqual([
    { kind: 'document', sourceDocumentId: 'doc-B', name: 'local.pdf' },
    { kind: 'step', title: 'Extraction', choice: 'Resume' },
  ])

  // Atomic batch rejection (no rejectedId, matching Desktop multi-item IPC) also commits 0 rows and
  // does NOT advance lastCommittedDocRef to doc-C.
  let rejectBatchC = true
  ;(transport.projectChat!.append as ReturnType<typeof vi.fn>).mockImplementation(
    async (_projectId: string, entries: readonly { id: string; entry: import('../shared/projectChat.contract').ProjectChatEntry }[]) => {
      if (rejectBatchC && entries.some(item => item.entry.kind === 'step' && item.entry.choice === 'Blocked')) {
        throw Object.assign(new Error('Remove the API key from your message before sending.'), {
          code: 'secret_in_message',
        })
      }
      persistedEntries.push(...entries.map(item => item.entry))
    },
  )
  hook.rerender({ repId: 'rep-C', docId: 'doc-C', name: 'c.pdf' })
  await act(async () => {
    hook.result.current.appendStep('Extraction', 'Blocked')
    await hook.result.current.flush?.()
  })
  expect(persistedEntries).toEqual([
    { kind: 'document', sourceDocumentId: 'doc-B', name: 'local.pdf' },
    { kind: 'step', title: 'Extraction', choice: 'Resume' },
  ])

  rejectBatchC = false
  await act(async () => {
    hook.result.current.appendStep('Extraction', 'Allowed')
    await hook.result.current.flush?.()
  })
  expect(persistedEntries).toEqual([
    { kind: 'document', sourceDocumentId: 'doc-B', name: 'local.pdf' },
    { kind: 'step', title: 'Extraction', choice: 'Resume' },
    { kind: 'document', sourceDocumentId: 'doc-C', name: 'c.pdf' },
    { kind: 'step', title: 'Extraction', choice: 'Allowed' },
  ])
})

it('preserves earlier committed document markers when a later batch for the same document is rejected, and threads correctionToken onto heard.said (Round 12 #1 & #10)', async () => {
  const TOKEN = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const initial: SchemaRevision = {
    schemaRevisionId: 'rev-1',
    extractionSchemaId: 'schema-1',
    revisionNumber: 1,
    origin: 'researcher-edit',
    createdAt: '2026-11-10T00:00:00.000Z',
    recordDescription: 'Letters',
    recordScope: 'records',
    schemaNodes: [{ id: 'sender', name: 'sender', type: 'string' }],
    stabilisedAt: null,
  }
  const persistedEntries: import('../shared/projectChat.contract').ProjectChatEntry[] = []
  let blockSecondB = false
  const editMock = vi.fn(async () => ({
    status: 'requested' as const,
    action: 'correct' as const,
    focus: null,
    correctionToken: TOKEN,
  }))
  const transport: SchemaChatTransport = {
    chat: vi.fn(async () => ({ kind: 'instruction' as const })),
    edit: editMock,
    cancelOperation: vi.fn(async () => {}),
    disableRecovery: true,
    projectChat: {
      list: vi.fn(async () => []),
      append: vi.fn(async (_projectId: string, entries: readonly { id: string; entry: import('../shared/projectChat.contract').ProjectChatEntry }[]) => {
        if (blockSecondB && entries.some(item => item.entry.kind === 'document' && item.entry.sourceDocumentId === 'doc-B')) {
          throw Object.assign(new Error('Remove the API key from your message before sending.'), {
            code: 'secret_in_message',
          })
        }
        persistedEntries.push(...entries.map(item => item.entry))
      }),
      clear: vi.fn(async () => {}),
    },
  }
  const schema = createSchemaEditorController(durableSchemaPersistence({
    projectContextId: 'project-1',
    initial,
    debounceMs: 0,
    append: async () => initial,
    initialize: async () => initial,
    listRevisions: async () => [],
    getRevision: async () => initial,
  }), { initialDraft: initial, initialExtractableRevisionId: initial.schemaRevisionId })
  controllers.push(schema)

  const hook = renderHook(
    (props: { repId: string; docId: string; name: string }) =>
      useSchemaChat({
        schema,
        sourceRepresentationId: props.repId,
        scope: { projectContextId: 'project-1', sourceDocumentId: props.docId, name: props.name },
        transport,
      }),
    { initialProps: { repId: 'rep-A', docId: 'doc-A', name: 'a.pdf' } },
  )
  await waitFor(() => expect(transport.projectChat!.list).toHaveBeenCalledOnce())

  // Build committed conversation spanning A -> B -> A.
  await act(async () => {
    hook.result.current.appendStep('Step A1', 'OK')
    await hook.result.current.flush?.()
  })
  hook.rerender({ repId: 'rep-B', docId: 'doc-B', name: 'b.pdf' })
  await act(async () => {
    hook.result.current.appendStep('Step B1', 'OK')
    await hook.result.current.flush?.()
  })
  hook.rerender({ repId: 'rep-A', docId: 'doc-A', name: 'a.pdf' })
  await act(async () => {
    hook.result.current.appendStep('Step A2', 'OK')
    await hook.result.current.flush?.()
  })

  // Return to B and add a rejected instruction -> ONLY the new rejected B marker & instruction are removed;
  // the earlier committed B marker before Step B1 MUST remain intact!
  blockSecondB = true
  hook.rerender({ repId: 'rep-B', docId: 'doc-B', name: 'b.pdf' })
  await act(async () => {
    hook.result.current.instructions.add('Bad secret instruction')
    await hook.result.current.flush?.()
  })
  const docMarkers = hook.result.current.messages.filter(m => m.role === 'document')
  expect(docMarkers).toEqual([
    { role: 'document', sourceDocumentId: 'doc-A', name: 'a.pdf' },
    { role: 'document', sourceDocumentId: 'doc-B', name: 'b.pdf' },
    { role: 'document', sourceDocumentId: 'doc-A', name: 'a.pdf' },
  ])

  // #1: send() returning `{ status: 'requested', action: 'correct', correctionToken }` forwards correctionToken onto heard.said
  //     and model history still attributes Step B1 to b.pdf!
  blockSecondB = false
  hook.rerender({ repId: 'rep-A', docId: 'doc-A', name: 'a.pdf' })
  await act(async () => {
    await hook.result.current.send('Fix record 1', null, { view: 'results', results: true }, { extractionId: 'ext-1', snapshotVersion: 1 })
  })
  expect(hook.result.current.heard?.action).toBe('correct')
  expect(hook.result.current.heard?.said?.correctionToken).toBe(TOKEN)
  const sentHistory = (editMock.mock.calls as unknown[][])[0]?.[4] as { role: string; text: string }[]
  const bMarkerIdx = sentHistory.findIndex(item => item.role === 'note' && item.text.includes('b.pdf'))
  const stepBIdx = sentHistory.findIndex(item => item.role === 'note' && item.text.includes('Step B1'))
  expect(bMarkerIdx).toBeGreaterThanOrEqual(0)
  expect(stepBIdx).toBeGreaterThan(bMarkerIdx)
})

it('restores visible document B marker when an earlier queued B instruction is rejected while keychain was locked, and forwards editToken in proposeTemplateChange (Round 13 #1 & #8)', async () => {
  const EDIT_TOKEN = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
  const initial: SchemaRevision = {
    schemaRevisionId: 'rev-1',
    extractionSchemaId: 'schema-1',
    revisionNumber: 1,
    origin: 'researcher-edit',
    createdAt: '2026-11-10T00:00:00.000Z',
    recordDescription: 'Letters',
    recordScope: 'records',
    schemaNodes: [{ id: 'sender', name: 'sender', type: 'string' }],
    stabilisedAt: null,
  }
  let keychainLocked = false
  const persistedEntries: import('../shared/projectChat.contract').ProjectChatEntry[] = []
  const editMock = vi.fn(async () => ({ status: 'declined' as const }))
  const transport: SchemaChatTransport = {
    chat: vi.fn(async () => ({ kind: 'instruction' as const })),
    edit: editMock,
    cancelOperation: vi.fn(async () => {}),
    disableRecovery: true,
    projectChat: {
      list: vi.fn(async () => []),
      append: vi.fn(async (_projectId: string, entries: readonly { id: string; entry: import('../shared/projectChat.contract').ProjectChatEntry }[]) => {
        if (keychainLocked) throw new Error('Keychain locked')
        if (entries.some(item => item.entry.kind === 'instruction' && item.entry.text.includes('sk-rejected'))) {
          throw Object.assign(new Error('Remove the API key from your message before sending.'), {
            code: 'secret_in_message',
          })
        }
        persistedEntries.push(...entries.map(item => item.entry))
      }),
      clear: vi.fn(async () => {}),
    },
  }
  const schema = createSchemaEditorController(durableSchemaPersistence({
    projectContextId: 'project-1',
    initial,
    debounceMs: 0,
    append: async () => initial,
    initialize: async () => initial,
    listRevisions: async () => [],
    getRevision: async () => initial,
  }), { initialDraft: initial, initialExtractableRevisionId: initial.schemaRevisionId })
  controllers.push(schema)

  const hook = renderHook(
    (props: { repId: string; docId: string; name: string }) =>
      useSchemaChat({
        schema,
        sourceRepresentationId: props.repId,
        scope: { projectContextId: 'project-1', sourceDocumentId: props.docId, name: props.name },
        transport,
      }),
    { initialProps: { repId: 'rep-A', docId: 'doc-A', name: 'a.pdf' } },
  )
  await waitFor(() => expect(transport.projectChat!.list).toHaveBeenCalledOnce())

  // 1. Commit an instruction on A.
  await act(async () => {
    hook.result.current.instructions.add('Keep dates from A')
    await hook.result.current.flush?.()
  })

  // 2. Keychain locks -> switch to B -> queue rejected I1 (owns visible marker m1), then valid I2 on B!
  keychainLocked = true
  hook.rerender({ repId: 'rep-B', docId: 'doc-B', name: 'b.pdf' })
  act(() => {
    hook.result.current.instructions.add('Bad sk-rejected secret on B')
  })
  await waitFor(() => expect(hook.result.current.unsaved).toBe(true))
  act(() => {
    hook.result.current.instructions.add('Keep recipient names from B')
  })

  // 3. Keychain unlocks -> Group 1 [m1, I1] rejected, Group 2 [docB, I2] commits!
  keychainLocked = false
  await act(async () => {
    await hook.result.current.flush?.()
  })

  // Persisted log has [docA, I_A, docB, I2].
  expect(persistedEntries).toEqual([
    { kind: 'document', sourceDocumentId: 'doc-A', name: 'a.pdf' },
    { kind: 'instruction', text: 'Keep dates from A' },
    { kind: 'document', sourceDocumentId: 'doc-B', name: 'b.pdf' },
    { kind: 'instruction', text: 'Keep recipient names from B' },
  ])

  // In-memory transcript MUST restore a doc-B marker before I2 (NOT leave I2 under doc-A!).
  const remainingDocMarkers = hook.result.current.messages.filter(m => m.role === 'document')
  expect(remainingDocMarkers).toEqual([
    { role: 'document', sourceDocumentId: 'doc-A', name: 'a.pdf' },
    { role: 'document', sourceDocumentId: 'doc-B', name: 'b.pdf' },
  ])
  const docBIndex = hook.result.current.messages.findIndex(m => m.role === 'document' && m.sourceDocumentId === 'doc-B')
  const validInstrId = hook.result.current.instructions.items.find(i => i.text === 'Keep recipient names from B')?.id
  const validInstrIndex = hook.result.current.messages.findIndex(m => m.role === 'instruction' && m.id === validInstrId)
  expect(docBIndex).toBeGreaterThan(-1)
  expect(validInstrIndex).toBeGreaterThan(docBIndex)

  // Subsequent model history MUST attribute I2 to b.pdf!
  await act(async () => {
    await hook.result.current.send('Check field')
  })
  const sentHistory = (editMock.mock.calls as unknown[][])[0]?.[4] as { role: string; text: string }[]
  const bNoteIdx = sentHistory.findIndex(item => item.role === 'note' && item.text.includes('b.pdf'))
  const i2Idx = sentHistory.findIndex(item => item.role === 'user' && item.text.includes('Keep recipient names from B'))
  expect(bNoteIdx).toBeGreaterThanOrEqual(0)
  expect(i2Idx).toBeGreaterThan(bNoteIdx)

  // #1: proposeTemplateChange forwards editToken to transport.edit.
  editMock.mockClear()
  await act(async () => {
    await hook.result.current.proposeTemplateChange('Add field notes', [{ role: 'user', text: 'Earlier' }], EDIT_TOKEN)
  })
  expect(editMock).toHaveBeenCalledOnce()
  expect((editMock.mock.calls as unknown[][])[0]?.[8]).toBe(EDIT_TOKEN)
})

it('clamps oversized chat replies without splitting UTF-16 surrogate pairs and ignores stale initial load after Clear (Round 14 #15 & #17)', async () => {
  const initial: SchemaRevision = {
    schemaRevisionId: 'rev-1',
    extractionSchemaId: 'schema-1',
    revisionNumber: 1,
    origin: 'researcher-edit',
    createdAt: '2026-11-10T00:00:00.000Z',
    recordDescription: 'Letters',
    recordScope: 'records',
    schemaNodes: [{ id: 'sender', name: 'sender', type: 'string' }],
    stabilisedAt: null,
  }
  const initialListGate = Promise.withResolvers<{ id: string; entry: import('../shared/projectChat.contract').ProjectChatEntry }[]>()
  const persistedAfterClear: import('../shared/projectChat.contract').ProjectChatEntry[] = []
  let cleared = false
  const longReplyWithEmoji = `${'a'.repeat(19_999)}📄 trailing`
  const transport: SchemaChatTransport = {
    chat: vi.fn(async () => ({ kind: 'answer' as const, answer: longReplyWithEmoji })),
    edit: vi.fn(async () => ({ status: 'answered' as const, answer: longReplyWithEmoji })),
    cancelOperation: vi.fn(async () => {}),
    disableRecovery: true,
    projectChat: {
      list: vi.fn(() => initialListGate.promise),
      append: vi.fn(async (_projectId: string, entries: readonly { id: string; entry: import('../shared/projectChat.contract').ProjectChatEntry }[]) => {
        if (cleared) persistedAfterClear.push(...entries.map(item => item.entry))
      }),
      clear: vi.fn(async () => { cleared = true }),
    },
  }
  const schema = createSchemaEditorController(durableSchemaPersistence({
    projectContextId: 'project-1',
    initial,
    debounceMs: 0,
    append: async () => initial,
    initialize: async () => initial,
    listRevisions: async () => [],
    getRevision: async () => initial,
  }), { initialDraft: initial, initialExtractableRevisionId: initial.schemaRevisionId })
  controllers.push(schema)

  const hook = renderHook(() =>
    useSchemaChat({
      schema,
      sourceRepresentationId: 'rep-A',
      scope: { projectContextId: 'project-1', sourceDocumentId: 'doc-A', name: `${'n'.repeat(499)}📄.pdf` },
      transport,
    }),
  )
  await waitFor(() => expect(transport.projectChat!.list).toHaveBeenCalledOnce())

  // #17: Append a guided step and Clear while initial GET (ending on doc-A) is still in flight.
  await act(async () => {
    hook.result.current.appendStep('Record scope', 'Catalog')
    await hook.result.current.flush?.()
    await hook.result.current.clearConversation()
  })

  // Now deliver the stale initial GET response ending on doc-A.
  await act(async () => {
    initialListGate.resolve([
      { id: 'old-doc', entry: { kind: 'document', sourceDocumentId: 'doc-A', name: 'a.pdf' } },
      { id: 'old-msg', entry: { kind: 'message', role: 'user', text: 'Before clear' } },
    ])
    await Promise.resolve()
    await Promise.resolve()
  })

  // Send a post-Clear message on doc-A whose model reply straddles the 20,000-unit clamp with a surrogate pair.
  await act(async () => {
    await hook.result.current.send('Tell me more')
    await hook.result.current.flush?.()
  })

  // #17: The post-Clear append MUST keep the document marker for doc-A (stale GET must not have restored lastCommittedDoc).
  expect(persistedAfterClear[0]).toMatchObject({ kind: 'document', sourceDocumentId: 'doc-A' })
  if (persistedAfterClear[0]?.kind === 'document') {
    expect(persistedAfterClear[0].name.length).toBe(499)
    expect(persistedAfterClear[0].name.isWellFormed()).toBe(true)
  }

  // #15: Persisted assistant reply MUST truncate cleanly at 19,999 code units with no lone high surrogate.
  const assistantEntry = persistedAfterClear.find(e => e.kind === 'message' && e.role === 'assistant')
  expect(assistantEntry).toBeDefined()
  if (assistantEntry?.kind === 'message') {
    expect(assistantEntry.text.length).toBe(19_999)
    expect(assistantEntry.text.isWellFormed()).toBe(true)
  }
})

it('threads generateToken from chat confirmation and supports recordDescription-only and mixed chat proposals (Round 15 #2 & #15)', async () => {
  const GEN_TOKEN = '12121212-1212-4121-8121-121212121212'
  // 1. #2: Pre-schema chat confirmation forwards generateToken onto heard.generateToken.
  const emptySchema = createSchemaEditorController(durableSchemaPersistence({
    projectContextId: 'project-1',
    initial: null,
    debounceMs: 0,
    append: async () => { throw new Error('unused') },
    initialize: async () => { throw new Error('unused') },
    listRevisions: async () => [],
    getRevision: async () => { throw new Error('unused') },
  }), {})
  controllers.push(emptySchema)
  const preTransport: SchemaChatTransport = {
    chat: vi.fn(async () => ({ kind: 'requested' as const, action: 'confirm' as const, focus: null, generateToken: GEN_TOKEN })),
    edit: vi.fn(async () => ({ status: 'declined' as const })),
    cancelOperation: vi.fn(async () => {}),
    disableRecovery: true,
    projectChat: { list: vi.fn(async () => []), append: vi.fn(async () => {}), clear: vi.fn(async () => {}) },
  }
  const preHook = renderHook(() =>
    useSchemaChat({
      schema: emptySchema,
      sourceRepresentationId: 'rep-A',
      scope: { projectContextId: 'project-1', sourceDocumentId: 'doc-A', name: 'a.pdf' },
      transport: preTransport,
    }),
  )
  await waitFor(() => expect(preTransport.projectChat!.list).toHaveBeenCalledOnce())
  await act(async () => {
    await preHook.result.current.ask('yes', null)
  })
  expect(preHook.result.current.heard).toMatchObject({ action: 'confirm', generateToken: GEN_TOKEN })

  // 2. #15: Description-only and mixed description + field chat edits open proposal review and apply cleanly.
  const initial: SchemaRevision = {
    schemaRevisionId: 'rev-1',
    extractionSchemaId: 'schema-1',
    revisionNumber: 1,
    origin: 'researcher-edit',
    createdAt: '2026-11-10T00:00:00.000Z',
    recordDescription: 'One burial entry.',
    recordScope: 'records',
    schemaNodes: [{ id: 'sender', name: 'sender', type: 'string' }],
    stabilisedAt: null,
  }
  const savedDefs: Array<{ recordDescription: string; fields: string[] }> = []
  let revNum = 1
  const schema = createSchemaEditorController(durableSchemaPersistence({
    projectContextId: 'project-1',
    initial,
    debounceMs: 0,
    append: async (_id, _expected, def) => {
      revNum += 1
      savedDefs.push({ recordDescription: def.recordDescription, fields: def.schemaNodes.map(n => n.name) })
      return { ...initial, schemaRevisionId: `rev-${revNum}`, revisionNumber: revNum, ...def }
    },
    initialize: async () => initial,
    listRevisions: async () => [],
    getRevision: async () => initial,
  }), { initialDraft: initial, initialRevisionNumber: 1, initialExtractableRevisionId: initial.schemaRevisionId })
  controllers.push(schema)

  const editMock = vi.fn()
    .mockResolvedValueOnce({
      status: 'proposed' as const,
      fields: {},
      additions: [],
      issues: [],
      recordDescription: 'One household record.',
    })
    .mockResolvedValueOnce({
      status: 'proposed' as const,
      fields: {},
      additions: [{ path: ['parish'], type: 'string' as const }],
      issues: [],
      recordDescription: 'One parish household record.',
    })
  const postTransport: SchemaChatTransport = {
    chat: vi.fn(async () => ({ kind: 'instruction' as const })),
    edit: editMock,
    cancelOperation: vi.fn(async () => {}),
    disableRecovery: true,
    projectChat: { list: vi.fn(async () => []), append: vi.fn(async () => {}), clear: vi.fn(async () => {}) },
  }
  const postHook = renderHook(() =>
    useSchemaChat({
      schema,
      sourceRepresentationId: 'rep-A',
      scope: { projectContextId: 'project-1', sourceDocumentId: 'doc-A', name: 'a.pdf' },
      transport: postTransport,
    }),
  )
  await waitFor(() => expect(postTransport.projectChat!.list).toHaveBeenCalledOnce())

  // (a) Description-only edit opens proposal review (never "leaves the template as it is"), canApply=true, applies description!
  await act(async () => {
    await postHook.result.current.send('Extract households instead of burials')
  })
  expect(postHook.result.current.proposalReview.pending?.recordDescription).toEqual({
    before: 'One burial entry.',
    after: 'One household record.',
  })
  expect(postHook.result.current.proposalReview.canApply).toBe(true)
  act(() => {
    expect(postHook.result.current.apply()).toBe(true)
  })
  await waitFor(() => expect(savedDefs).toHaveLength(1))
  expect(schema.snapshot().draft?.recordDescription).toBe('One household record.')
  expect(savedDefs[0]).toEqual({ recordDescription: 'One household record.', fields: ['sender'] })

  // (b) Mixed edit (description + added field) applies BOTH atomically in one save!
  await act(async () => {
    await postHook.result.current.send('Add parish and mention parish in record description')
  })
  expect(postHook.result.current.proposalReview.pending?.recordDescription?.after).toBe('One parish household record.')
  expect(postHook.result.current.proposalReview.pending?.changes).toHaveLength(1)
  act(() => {
    expect(postHook.result.current.apply()).toBe(true)
  })
  await waitFor(() => expect(savedDefs).toHaveLength(2))
  expect(savedDefs[1]).toEqual({ recordDescription: 'One parish household record.', fields: ['sender', 'parish'] })
})

it('threads extractToken from chat confirmation and captures initiating targets before slow pre-IPC autosave (Round 16 #2 & #3)', async () => {
  const EXTRACT_TOKEN_EDIT = '16161616-1616-4161-8161-161616161616'
  const EXTRACT_TOKEN_ASK = '26262626-2626-4262-8262-262626262626'

  // 1. #3 + #2 (post-schema send): captureTargets() runs synchronously BEFORE slow requestModelEdit() autosave,
  //    so changing the live provider mid-autosave STILL sends the pre-autosave snapshot to transport.edit(),
  //    and response.extractToken propagates onto heard.extractToken!
  const initial: SchemaRevision = {
    schemaRevisionId: 'rev-1',
    extractionSchemaId: 'schema-1',
    revisionNumber: 1,
    origin: 'researcher-edit',
    createdAt: '2026-11-10T00:00:00.000Z',
    recordDescription: 'Letters',
    recordScope: 'records',
    schemaNodes: [{ id: 'sender', name: 'sender', type: 'string' }],
    stabilisedAt: null,
  }
  const autosaveGate = Promise.withResolvers<SchemaRevision>()
  const schema = createSchemaEditorController(durableSchemaPersistence({
    projectContextId: 'project-1',
    initial,
    debounceMs: 60_000,
    append: async () => autosaveGate.promise,
    initialize: async () => initial,
    listRevisions: async () => [],
    getRevision: async () => initial,
  }), { initialDraft: initial, initialRevisionNumber: 1, initialExtractableRevisionId: initial.schemaRevisionId })
  controllers.push(schema)

  let activeProvider = 'provider-A'
  const editMock = vi.fn(async () => ({
    status: 'requested' as const,
    action: 'confirm' as const,
    focus: null,
    extractToken: EXTRACT_TOKEN_EDIT,
  }))
  const transport: SchemaChatTransport = {
    captureTargets: vi.fn(() => ({ chat: activeProvider, schema: activeProvider })),
    chat: vi.fn(async () => ({ kind: 'answer' as const, answer: 'ok' })),
    edit: editMock,
    cancelOperation: vi.fn(async () => {}),
    disableRecovery: true,
    projectChat: { list: vi.fn(async () => []), append: vi.fn(async () => {}), clear: vi.fn(async () => {}) },
  }
  const hook = renderHook(() =>
    useSchemaChat({
      schema,
      sourceRepresentationId: 'rep-A',
      scope: { projectContextId: 'project-1', sourceDocumentId: 'doc-A', name: 'a.pdf' },
      transport,
    }),
  )
  await waitFor(() => expect(transport.projectChat!.list).toHaveBeenCalledOnce())

  // Make the template dirty so send() awaits schema.requestModelEdit() -> slow append().
  act(() => {
    schema.commit(nodes => [...nodes, { id: 'date', name: 'date', type: 'string' }], 'Add date')
  })
  expect(schema.snapshot().save?.status).toBe('dirty')

  let sending!: Promise<void>
  act(() => {
    sending = hook.result.current.send('yes', null)
  })
  // captureTargets() MUST have run synchronously BEFORE autosave resolves.
  expect(transport.captureTargets).toHaveBeenCalledOnce()
  expect(editMock).not.toHaveBeenCalled()

  // Switch live provider to provider-B while autosave is still pending.
  activeProvider = 'provider-B'
  await act(async () => {
    autosaveGate.resolve({
      ...initial,
      schemaRevisionId: 'rev-2',
      revisionNumber: 2,
      schemaNodes: [...initial.schemaNodes, { id: 'date', name: 'date', type: 'string' }],
    })
    await sending
  })

  expect(editMock).toHaveBeenCalledOnce()
  // 10th arg (index 9) carries the pre-autosave provider-A snapshot, NOT provider-B!
  expect((editMock.mock.calls as unknown[][])[0]?.[9]).toEqual({ chat: 'provider-A', schema: 'provider-A' })
  // #2: heard.extractToken is propagated from edit()'s 'requested' reply.
  expect(hook.result.current.heard).toMatchObject({ action: 'confirm', extractToken: EXTRACT_TOKEN_EDIT })

  // 2. #2 + #3 (pre-schema ask): forwards capturedTargets to transport.chat() and extractToken to heard.extractToken.
  const emptySchema = createSchemaEditorController(durableSchemaPersistence({
    projectContextId: 'project-1',
    initial: null,
    debounceMs: 0,
    append: async () => { throw new Error('unused') },
    initialize: async () => { throw new Error('unused') },
    listRevisions: async () => [],
    getRevision: async () => { throw new Error('unused') },
  }), {})
  controllers.push(emptySchema)
  const chatMock = vi.fn(async () => ({
    kind: 'requested' as const,
    action: 'confirm' as const,
    focus: null,
    extractToken: EXTRACT_TOKEN_ASK,
  }))
  const preTransport: SchemaChatTransport = {
    captureTargets: vi.fn(() => ({ chat: 'provider-A', schema: 'provider-A' })),
    chat: chatMock,
    edit: vi.fn(async () => ({ status: 'declined' as const })),
    cancelOperation: vi.fn(async () => {}),
    disableRecovery: true,
    projectChat: { list: vi.fn(async () => []), append: vi.fn(async () => {}), clear: vi.fn(async () => {}) },
  }
  const preHook = renderHook(() =>
    useSchemaChat({
      schema: emptySchema,
      sourceRepresentationId: 'rep-A',
      scope: { projectContextId: 'project-1', sourceDocumentId: 'doc-A', name: 'a.pdf' },
      transport: preTransport,
    }),
  )
  await waitFor(() => expect(preTransport.projectChat!.list).toHaveBeenCalledOnce())
  await act(async () => {
    await preHook.result.current.ask('yes', null)
  })
  expect(chatMock).toHaveBeenCalledOnce()
  expect((chatMock.mock.calls as unknown[][])[0]?.[6]).toEqual({ chat: 'provider-A', schema: 'provider-A' })
  expect(preHook.result.current.heard).toMatchObject({ action: 'confirm', extractToken: EXTRACT_TOKEN_ASK })
})

it('removes an abandoned optimistic edit message when Clear template resets an in-flight request so later questions omit it from model history (Round 20 #12)', async () => {
  const initial: SchemaRevision = {
    schemaRevisionId: 'rev-1',
    extractionSchemaId: 'schema-1',
    revisionNumber: 1,
    origin: 'researcher-edit',
    createdAt: '2026-11-10T00:00:00.000Z',
    recordDescription: 'Letters',
    recordScope: 'records',
    schemaNodes: [{ id: 'sender', name: 'sender', type: 'string' }],
    stabilisedAt: null,
  }
  const schema = createSchemaEditorController(durableSchemaPersistence({
    projectContextId: 'project-1',
    initial,
    debounceMs: 0,
    append: async () => initial,
    initialize: async () => initial,
    listRevisions: async () => [],
    getRevision: async () => initial,
  }), { initialDraft: initial, initialExtractableRevisionId: initial.schemaRevisionId })
  controllers.push(schema)

  const chatHistories: Array<Array<{ role: string; text: string }>> = []
  const transport: SchemaChatTransport = {
    chat: vi.fn(async (_ctx, _msg, _signal, _opId, history) => {
      chatHistories.push((history ?? []) as Array<{ role: string; text: string }>)
      return { kind: 'answer' as const, answer: 'Page 1 is dated 1854.' }
    }),
    edit: vi.fn((_ctx, _msg, signal) => new Promise<{ status: 'declined' }>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
    })),
    cancelOperation: vi.fn(async () => {}),
    disableRecovery: true,
    projectChat: { list: vi.fn(async () => []), append: vi.fn(async () => {}), clear: vi.fn(async () => {}) },
  }

  const hook = renderHook(() =>
    useSchemaChat({
      schema,
      sourceRepresentationId: 'rep-A',
      scope: { projectContextId: 'project-1', sourceDocumentId: 'doc-A', name: 'a.pdf' },
      transport,
    }),
  )
  await waitFor(() => expect(transport.projectChat!.list).toHaveBeenCalledOnce())

  // 1. Start a slow template-edit request (optimistically appends user message).
  let pendingEdit!: Promise<void>
  act(() => {
    pendingEdit = hook.result.current.send('Add abandoned parish field')
  })
  await waitFor(() => expect(transport.edit).toHaveBeenCalledOnce())
  expect(hook.result.current.messages.some(m => m.role === 'user' && m.text === 'Add abandoned parish field')).toBe(true)

  // 2. Clear the template while the edit request is still pending (bumps replacementVersion -> calls reset()).
  await act(async () => {
    await schema.reset()
    await pendingEdit
  })

  // Abandoned optimistic user message MUST be gone from local transcript immediately!
  expect(hook.result.current.messages.some(m => m.role === 'user' && m.text === 'Add abandoned parish field')).toBe(false)

  // 3. Subsequent pre-template question MUST NOT include the abandoned edit in model history!
  await act(async () => {
    await hook.result.current.ask('What year is on page 1?', null)
  })
  expect(chatHistories).toHaveLength(1)
  expect(chatHistories[0]!.some(entry => entry.text.includes('Add abandoned parish field'))).toBe(false)
})
