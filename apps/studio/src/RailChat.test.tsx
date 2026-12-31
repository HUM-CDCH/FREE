// @vitest-environment jsdom
import { useState } from 'react'
import { testSchemaPersistence } from './test/schemaPersistence'

import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkflowCard } from './RailLayout'
import RailChat, { type RailChatProps } from './RailChat'
import { SchemaInstructionsDrawer } from './SchemaInstructions'
import { useSchemaInstructions } from './useSchemaInstructions'
import { PROJECT_CHAT_TEXT_LIMIT } from '../shared/projectChat.contract'
import SchemaConversation from './SchemaConversation'
import { useSchemaChat, type HeardRequest } from './useSchemaChat'
import { NO_RESULTS_REPLY, type ResultCorrections } from './useResultCorrections'
import { createSchemaEditorController, durableSchemaPersistence, type SchemaEditorController } from './currentSchemaRevision'

afterEach(cleanup)

function schemaWithFields(): SchemaEditorController {
  return createSchemaEditorController(testSchemaPersistence(), {
    initialDraft: { recordDescription: 'One letter.', schemaNodes: [{ id: 'sender', name: 'sender', type: 'string' }] },
  })
}

function Harness(props: Omit<RailChatProps, 'chat'>) {
  const chat = useSchemaChat({ schema: props.schema })
  return <RailChat {...props} chat={chat} />
}

function renderChat(props: Partial<Omit<RailChatProps, 'chat'>> = {}) {
  const all = { schema: schemaWithFields(), sourceDocumentName: 'letters.pdf', latest: null, onShowView: vi.fn(), ...props }
  render(<Harness {...all} />)
  return all
}

describe('RailChat', () => {
  it.each(['reply', 'edit'] as const)('waits for a pending %s before offering Record Scope', (request) => {
    const props = { schema: schemaWithFields(), sourceDocumentName: 'letters.pdf', latest: null,
      onShowView: vi.fn(), recordScope: { value: null, onChange: vi.fn() } }
    function PendingRequest({ busy }: { busy: boolean }) {
      const chat = useSchemaChat({ schema: props.schema })
      return <RailChat {...props} chat={{ ...chat, loading: busy && request === 'edit',
        asking: busy && request === 'reply' ? 'make it simpler' : null }} />
    }
    const view = render(<PendingRequest busy={false} />)
    expect(screen.getByRole('region', { name: 'One record or many?' })).toBeVisible()
    view.rerender(<PendingRequest busy />)
    expect(screen.queryByRole('region', { name: 'One record or many?' })).not.toBeInTheDocument()
    view.rerender(<PendingRequest busy={false} />)
    expect(screen.getByRole('region', { name: 'One record or many?' })).toBeVisible()
  })

  it('asks for Generate template before the first template and generates with the kept instructions', () => {
    const onGenerate = vi.fn()
    renderChat({ schema: createSchemaEditorController(testSchemaPersistence()), onGenerate })
    // No source to ask about: a message is kept as an instruction directly.
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'Focus on senders' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    const step = screen.getByRole('region', { name: 'Generate template' })
    fireEvent.click(within(step).getByRole('button', { name: 'Generate template (1 instruction)' }))
    expect(onGenerate).toHaveBeenCalledExactlyOnceWith('Focus on senders')
    expect(screen.getByText('Generate template (1 instruction)', { selector: 'span' })).toBeInTheDocument()
  })

  it('switching to an existing template from History does not announce a new generation', () => {
    const schema = createSchemaEditorController(testSchemaPersistence({
      extractionSchemaId: () => 'schema-B', reconcile: () => 'adopted',
    }))
    renderChat({ schema, onGenerate: vi.fn() })
    act(() => {
      expect(schema.reconcileServerState({
        schemaRevisionId: 'revision-A', extractionSchemaId: 'schema-A', revisionNumber: 1,
        stabilisedAt: null, recordScope: 'document',
        recordDescription: 'One letter.', schemaNodes: [{ id: 'sender', name: 'sender', type: 'string' }],
      }, { allowSchemaSwitch: true })).toBe('adopted')
    })
    expect(schema.snapshot().view).toBe('editing')
    expect(screen.queryByRole('region', { name: 'Template ready' })).not.toBeInTheDocument()
  })

  it('stops at Template ready once a generation finishes, until the researcher goes on', async () => {
    // A generation joins a durable chain: this one initializes it.
    const schema = createSchemaEditorController({ ...testSchemaPersistence(),
      initialize: async (definition) => ({ schemaRevisionId: 'revision-1', extractionSchemaId: 'schema-1', revisionNumber: 1, recordScope: null,
        origin: 'suggestion', createdAt: '2026-11-10T00:00:00.000Z', stabilisedAt: null, ...definition }) as never })
    const all = renderChat({ schema, onGenerate: vi.fn() })
    await act(async () => { await schema.generate(async () => ({ _description: 'One letter.', sender: 'string' })) })
    const step = screen.getByRole('region', { name: 'Template ready' })
    expect(within(step).getByText('Look at the template before going on?')).toBeVisible()
    // Viewing the template keeps the step; Continue ends it.
    fireEvent.click(within(step).getByRole('button', { name: /View template/ }))
    expect(all.onShowView).toHaveBeenCalledWith('schema')
    expect(screen.getByRole('region', { name: 'Template ready' })).toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('region', { name: 'Template ready' })).getByRole('button', { name: /Continue/ }))
    expect(screen.queryByRole('region', { name: 'Template ready' })).not.toBeInTheDocument()
     // Generated again over the template (the editor never leaves it), the chat stops there again.
    await act(async () => { await schema.generate(async () => ({ _description: 'One letter.', sender: 'string', date: 'string' })) })
    expect(screen.getByRole('region', { name: 'Template ready' })).toBeInTheDocument()
  })

  it('submits one replacement and never starts another run on a late STOPPED notification', async () => {
    let saved: import('./schemaSaveCoordinator').SchemaSaveState | null = null
    const listeners = new Set<() => void>()
    const schema = createSchemaEditorController({ ...testSchemaPersistence(),
      saveState: () => saved,
      onChange: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      initialize: async (definition) => {
        const revision = { schemaRevisionId: 'revision-2', extractionSchemaId: 'schema-1', revisionNumber: 2, recordScope: null,
          origin: 'suggestion' as const, createdAt: '2026-11-11T00:00:00.000Z', stabilisedAt: null, ...definition }
        saved = { status: 'saved', acknowledged: revision, draft: definition, recordScope: null }
        for (const listener of listeners) listener()
        return revision as never
      } })
    const command = vi.fn()
    const start = vi.fn(), restart = vi.fn()
    const props = { schema, sourceDocumentName: 'letters.pdf', onShowView: vi.fn(), recordScope: { value: 'document' as const, onChange: vi.fn() },
      onGenerate: vi.fn(), control: { command, busy: false, continueBlocked: null, continueDescription: 'Continue.', pauseDescription: 'Pause.' } }
    const at = (status: 'FAILED' | 'STOPPING' | 'STOPPED', available = false) => ({
      ...props, run: { start, restart, available, unavailableReason: null },
      latest: { extractionId: 'extraction-1', schemaRevisionId: 'revision-1', status, progress: null, toCheck: null } })
    const view = render(<Harness {...at('FAILED')} />)
    await act(async () => { await schema.generate(async () => ({ _description: 'One letter.', sender: 'string' })) })
    fireEvent.click(within(screen.getByRole('region', { name: 'Template ready' })).getByRole('button', { name: /Continue/ }))
    fireEvent.click(within(screen.getByRole('region', { name: 'Extraction' })).getByRole('button', { name: /Run again with the current template/ }))
    expect(command).not.toHaveBeenCalled()
    expect(restart).toHaveBeenCalledExactlyOnceWith()
    view.rerender(<Harness {...at('STOPPING')} />)
    expect(start).not.toHaveBeenCalled()
    view.rerender(<Harness {...at('STOPPED', true)} />)
    expect(start).not.toHaveBeenCalled()
    expect(restart).toHaveBeenCalledOnce()
    view.rerender(<Harness {...at('STOPPED', true)} />)
    expect(start).not.toHaveBeenCalled()
    expect(restart).toHaveBeenCalledOnce()
  })

  it('stops at Results ready once a run seen at work completes, until the researcher goes on', () => {
    const schema = schemaWithFields()
    const onShowView = vi.fn()
    const props = { schema, sourceDocumentName: 'letters.pdf', onShowView, recordScope: { value: 'document' as const, onChange: vi.fn() },
      run: { start: vi.fn(), available: true, unavailableReason: null } }
    const at = (status: 'RUNNING' | 'COMPLETED', extractionId = 'extraction-1') =>
      ({ extractionId, schemaRevisionId: 'revision-1', status, progress: null, toCheck: 2 })
    // A run already completed when the chat first sees it asks nothing.
    const view = render(<Harness {...props} latest={at('COMPLETED', 'extraction-0')} />)
    expect(screen.queryByRole('region', { name: 'Results ready' })).not.toBeInTheDocument()
    view.rerender(<Harness {...props} latest={at('RUNNING')} />)
    view.rerender(<Harness {...props} latest={at('COMPLETED')} />)
    const step = screen.getByRole('region', { name: 'Results ready' })
    expect(within(step).getByText('Look at the results? 2 values to check.')).toBeVisible()
    // Opening Results keeps the step; Continue ends it.
    fireEvent.click(within(step).getByRole('button', { name: /Open Results/ }))
    expect(onShowView).toHaveBeenCalledWith('results')
    fireEvent.click(within(screen.getByRole('region', { name: 'Results ready' })).getByRole('button', { name: /Continue/ }))
    expect(screen.queryByRole('region', { name: 'Results ready' })).not.toBeInTheDocument()
  })

  it('brings Generate template back when a message asks for a template before the first one', () => {
    const schema = createSchemaEditorController(testSchemaPersistence())
    const props = { schema, sourceDocumentName: 'letters.pdf', latest: null, onShowView: vi.fn(), onGenerate: vi.fn() }
    const clearHeard = vi.fn()
    function Heard({ heard }: { heard: HeardRequest | null }) {
      const chat = useSchemaChat({ schema })
      return <RailChat {...props} chat={{ ...chat, heard, clearHeard }} />
    }
    const view = render(<Heard heard={null} />)
    fireEvent.keyDown(screen.getByRole('region', { name: 'Generate template' }), { key: 'Escape' })
    expect(screen.queryByRole('region', { name: 'Generate template' })).not.toBeInTheDocument()
    view.rerender(<Heard heard={{ action: 'generate', offer: null }} />)
    expect(screen.getByRole('region', { name: 'Generate template' })).toBeVisible()
    expect(clearHeard).toHaveBeenCalledOnce()
    // Generating is still the researcher's choice.
    expect(props.onGenerate).not.toHaveBeenCalled()
  })

  it('shows each instruction where it was said, between the replies around it', () => {
    renderChat({ schema: createSchemaEditorController(testSchemaPersistence()), onGenerate: vi.fn() })
    const say = (text: string) => {
      const input = screen.getByRole('textbox')
      fireEvent.change(input, { target: { value: text } })
      fireEvent.keyDown(input, { key: 'Enter' })
    }
    say('Focus on senders')
    fireEvent.keyDown(screen.getByRole('region', { name: 'Generate template' }), { key: 'Escape' })
    say('Also the dates')
    const first = screen.getByRole('note', { name: 'Instruction 1' })
    // Setting the step aside is not noted, but the chat's reply to it is.
    const step = screen.getByText('If you need help, please use the chat box below.')
    const second = screen.getByRole('note', { name: 'Instruction 2' })
    expect(first.compareDocumentPosition(step) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(step.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('takes an instruction typed into the composer the Generate template step carries, and Esc still closes it', () => {
    const onGenerate = vi.fn()
    renderChat({ schema: createSchemaEditorController(testSchemaPersistence()), onGenerate })
    const step = screen.getByRole('region', { name: 'Generate template' })
    // The card carries the chat's composer as its last option: the only field there is, which its number focuses.
    const tell = within(step).getByRole('textbox', { name: 'Tell me what to focus on, or ask about the document…' })
    expect(screen.getAllByRole('textbox')).toEqual([tell])
    fireEvent.keyDown(step, { key: '2' })
    expect(tell).toHaveFocus()
    fireEvent.change(tell, { target: { value: 'Focus on senders' } })
    fireEvent.keyDown(tell, { key: 'Enter' })
    // Said in the conversation, and kept for the generation: no step answer is folded in for it.
    expect(screen.getByText('Focus on senders')).toBeInTheDocument()
    expect(screen.getByRole('textbox')).toHaveValue('')
    fireEvent.click(within(screen.getByRole('region', { name: 'Generate template' })).getByRole('button', { name: 'Generate template (1 instruction)' }))
    expect(onGenerate).toHaveBeenCalledExactlyOnceWith('Focus on senders')
    // A new instruction asked again; Esc closes the step until the next one.
    fireEvent.keyDown(within(screen.getByRole('region', { name: 'Generate template' })).getByRole('textbox'), { key: 'Escape' })
    expect(screen.queryByRole('region', { name: 'Generate template' })).not.toBeInTheDocument()
    // Closed, the step folds to its title line: generating is still one click away, and the title brings it back.
    const folded = screen.getByRole('region', { name: 'Generate template, set aside' })
    expect(within(folded).getByText('· 1 instruction')).toBeInTheDocument()
    onGenerate.mockClear()
    fireEvent.click(within(folded).getByRole('button', { name: 'Generate template (1 instruction)' }))
    expect(onGenerate).toHaveBeenCalledExactlyOnceWith('Focus on senders')
    fireEvent.click(within(folded).getByRole('button', { name: 'Show the Generate template step' }))
    expect(screen.getByRole('region', { name: 'Generate template' })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Generate template, set aside' })).not.toBeInTheDocument()
  })

  it('blocks Clear if an earlier template request becomes visible while the confirmation is open', async () => {
    const schema = createSchemaEditorController(testSchemaPersistence())
    const clear = vi.fn()
    function Recovering({ running }: { running: boolean }) {
      const chat = useSchemaChat({ schema })
      const recovery = { ...chat.recovery, running: running ? [{
        kind: 'generation' as const, status: 'RUNNING' as const, operationId: 'earlier', workflowId: 'suggestion:earlier',
        instruction: 'Earlier', createdAt: new Date().toISOString(), failure: null,
        baseSchemaRevisionId: null, template: null, sourceCoverage: null,
      }] : [] }
      return <RailChat schema={schema} sourceDocumentName="letters.pdf" latest={null} onShowView={vi.fn()} onGenerate={vi.fn()}
        chat={{ ...chat, clearConversation: clear, recovery }} />
    }
    const page = render(<Recovering running={false} />)
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'Keep titles' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    const trigger = screen.getByRole('button', { name: 'Clear conversation' })
    fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog', { name: 'Clear the conversation?' })
    expect(dialog).toHaveTextContent('template proposals')
    page.rerender(<Recovering running />)
    expect(trigger).toBeDisabled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Clear conversation' }))
    await waitFor(() => expect(dialog).toHaveTextContent('Wait for the pending'))
    expect(clear).not.toHaveBeenCalled()
  })

  it('clears the whole conversation once confirmed, and the Generate template step asks afresh', async () => {
    const onGenerate = vi.fn()
    renderChat({ schema: createSchemaEditorController(testSchemaPersistence()), onGenerate })
    // Nothing said yet: nothing to clear.
    expect(screen.queryByRole('button', { name: 'Clear conversation' })).not.toBeInTheDocument()
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'Focus on senders' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(within(screen.getByRole('region', { name: 'Generate template' })).getByRole('textbox'), { key: 'Escape' })
    expect(screen.getByRole('region', { name: 'Generate template, set aside' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Clear conversation' }))
    const dialog = screen.getByRole('dialog', { name: 'Clear the conversation?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Clear conversation' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.queryByText('Focus on senders')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Clear conversation' })).not.toBeInTheDocument()
    // The step set aside is asked again, now with no instruction kept.
    const step = screen.getByRole('region', { name: 'Generate template' })
    fireEvent.click(within(step).getByRole('button', { name: 'Generate template' }))
    expect(onGenerate).toHaveBeenCalledExactlyOnceWith('')
  })

  it('saves the Record Scope from its step and folds the answer into the conversation', () => {
    const onChange = vi.fn()
    renderChat({ recordScope: { value: null, onChange } })
    fireEvent.click(screen.getByRole('button', { name: /^Many records per document/ }))
    expect(onChange).toHaveBeenCalledExactlyOnceWith('records')
    // The step's title, and its answer folded into the open conversation.
    expect(screen.getAllByText('One record or many?')).toHaveLength(2)
  })

  it('runs the extraction from its step, with keys 1 and Esc', () => {
    const start = vi.fn()
    renderChat({ recordScope: { value: 'records', onChange: vi.fn() }, run: { start, available: true, unavailableReason: null } })
    const step = screen.getByRole('region', { name: 'Run extraction' })
    fireEvent.keyDown(step, { key: '1' })
    expect(start).toHaveBeenCalledOnce()
  })

  it('keeps a dismissed step away', () => {
    renderChat({ recordScope: { value: 'records', onChange: vi.fn() }, run: { start: vi.fn(), available: true, unavailableReason: null } })
    fireEvent.click(within(screen.getByRole('region', { name: 'Run extraction' })).getByRole('button', { name: 'Not yet' }))
    expect(screen.queryByRole('region', { name: 'Run extraction' })).not.toBeInTheDocument()
    // Turning every option down does nothing, so it is not noted; the chat points to its box.
    expect(screen.queryByText(/Not yet/)).not.toBeInTheDocument()
    expect(screen.getByText('If you need help, please use the chat box below.')).toBeInTheDocument()
  })

  it('sets a step aside for what is typed instead, said in the conversation', () => {
    const start = vi.fn()
    renderChat({ recordScope: { value: 'records', onChange: vi.fn() }, run: { start, available: true, unavailableReason: null } })
    const step = screen.getByRole('region', { name: 'Run extraction' })
    const instead = within(step).getByRole('textbox', { name: 'Something else? Say what to do instead…' })
    fireEvent.keyDown(step, { key: '3' })
    expect(instead).toHaveFocus()
    fireEvent.change(instead, { target: { value: 'Add a recipient field first' } })
    fireEvent.keyDown(instead, { key: 'Enter' })
    expect(screen.queryByRole('region', { name: 'Run extraction' })).not.toBeInTheDocument()
    expect(screen.getByText('Add a recipient field first')).toBeInTheDocument()
    expect(screen.queryByText(/Not yet/)).not.toBeInTheDocument()
    expect(screen.queryByText(/If you need help/)).not.toBeInTheDocument()
    expect(start).not.toHaveBeenCalled()
  })

  it('shows the step and the composer under another view, and answers a message there, leaving the view as it is', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
    const { onShowView } = renderChat({ mode: 'step', recordScope: { value: null, onChange: vi.fn() } })
    expect(screen.queryByRole('region', { name: 'Conversation' })).not.toBeInTheDocument()
    // The step is folded to its title line with its options, leaving the view the rail's height; its title unfolds
    // it, ⌄ folds it back.
    const step = within(screen.getByRole('region', { name: 'One record or many?' }))
    const question = 'Does each document hold one record, or many?'
    expect(step.getByRole('button', { name: 'Many records per document' })).toBeVisible()
    expect(step.queryByText(question)).not.toBeInTheDocument()
    fireEvent.click(step.getByRole('button', { name: 'Show the One record or many? step' }))
    expect(within(screen.getByRole('region', { name: 'One record or many?' })).getByText(question)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Fold the step' }))
    expect(screen.queryByText(question)).not.toBeInTheDocument()
    const input = screen.getByPlaceholderText('Describe a change to the template…')
    fireEvent.change(input, { target: { value: 'Add a recipient' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.getByRole('status')).toHaveTextContent('Working on it…')
    // The reply shows above the composer; the conversation opens only when it is clicked.
    const reply = await screen.findByRole('button', { name: /^Error:/ })
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(onShowView).not.toHaveBeenCalled()
    fireEvent.click(reply)
    expect(onShowView).toHaveBeenCalledExactlyOnceWith('chat')
    vi.unstubAllGlobals()
  })

  it('leaves the view as it is for a choice that moves on under another view, and opens the view a choice asks for', () => {
    const { onShowView } = renderChat({ mode: 'step', recordScope: { value: null, onChange: vi.fn() } })
    fireEvent.click(within(screen.getByRole('region', { name: 'One record or many?' })).getByRole('button', { name: 'View template' }))
    expect(onShowView).toHaveBeenCalledExactlyOnceWith('schema')
    fireEvent.click(within(screen.getByRole('region', { name: 'One record or many?' })).getByRole('button', { name: /Many records per document/ }))
    expect(onShowView).toHaveBeenCalledOnce()
  })

  it('leaves the view as it is for a run\'s controls', () => {
    const command = vi.fn()
    const { onShowView } = renderChat({ mode: 'step', recordScope: { value: 'records', onChange: vi.fn() },
      run: { start: vi.fn(), available: true, unavailableReason: null },
      control: { command, busy: false, continueBlocked: null, continueDescription: 'Continue.', pauseDescription: 'Pause.' },
      latest: { extractionId: 'extraction-1', schemaRevisionId: 'revision-1', status: 'RUNNING', progress: null, toCheck: null } })
    fireEvent.click(within(screen.getByRole('region', { name: 'Extraction' })).getByRole('button', { name: /Pause extraction/ }))
    expect(command).toHaveBeenCalledExactlyOnceWith('pause')
    expect(onShowView).not.toHaveBeenCalled()
  })

  it('opens Results after a finished run', () => {
    const onShowView = vi.fn()
    renderChat({
      onShowView,
      recordScope: { value: 'records', onChange: vi.fn() },
      run: { start: vi.fn(), available: true, unavailableReason: null },
      latest: { extractionId: 'extraction-1', schemaRevisionId: 'missing', status: 'COMPLETED', progress: 'Completed · 3 records found', toCheck: 2 },
    })
    // The schema changed since that run (its revision is not this draft's): a new run is offered, not the review.
    expect(screen.getByRole('region', { name: 'Run extraction again' })).toBeInTheDocument()
    expect(onShowView).not.toHaveBeenCalled()
  })
})

describe('the approval and the trial on more documents (ADR 0041)', () => {
  afterEach(() => localStorage.clear())
  const member = (sourceDocumentId: string) => ({ extractionId: `extraction-${sourceDocumentId}`, sourceDocumentId,
    sourceRepresentationRevisionId: `source-${sourceDocumentId}`, executionStatus: 'COMPLETED' as const, completed: true, reviewable: true, missingCount: 0,
    currentReview: { snapshotVersion: 1, feedbackVersion: 0, createdAt: '2026-11-01T00:00:00.000Z', schemaRevisionId: 'revision-2' } })
  const project = () => ({
    guide: {
      summary: { phase: 'approve' as const, extractionCount: 2, extractedSourceDocumentCount: 2, reviewedSourceDocumentCount: 2,
        staleSourceDocumentCount: 0, pendingExtractionSourceDocumentCount: 1, currentSchemaRevisionId: 'revision-2', schemaStabilised: false,
        currentSchemaRevisionReviewed: true, lastActivityAt: '2026-11-01T00:00:00.000Z', runningBatch: null },
      documents: ['a', 'b', 'c'].map((id) => ({ id, name: `${id}.pdf` })), currentDocumentId: 'a',
      batches: [{ batchExtractionId: 'trial-1', projectContextId: 'project-1', schemaRevisionId: 'revision-2', extractionSchemaId: 'schema',
        extractionSchemaName: 'Letters', schemaRevisionNumber: 2, strategy: 'CATALOG' as const, executionStatus: 'COMPLETED' as const,
        createdAt: '2026-11-01T00:00:00.000Z', trial: true, members: [member('a'), member('b')] }],
      latest: null, roundId: null, busy: false, error: null,
    },
    start: vi.fn(), approve: vi.fn(), stopBatch: vi.fn(), open: vi.fn(), openProject: vi.fn(), id: 'project-1', addDocuments: vi.fn(),
  })

  const schemaWithSavedRevision = () => {
    const acknowledged = {
      schemaRevisionId: 'revision-2',
      extractionSchemaId: 'schema',
      revisionNumber: 2,
      recordDescription: 'One letter.',
      recordScope: 'records' as const,
      schemaNodes: [{ id: 'sender', name: 'sender', type: 'string' as const }],
      origin: 'suggestion' as const,
      createdAt: '2026-11-01T00:00:00.000Z',
      stabilisedAt: null,
    }
    return createSchemaEditorController(
      {
        ...testSchemaPersistence(),
        saveState: () => ({
          status: 'saved',
          acknowledged,
          draft: { recordDescription: acknowledged.recordDescription, schemaNodes: acknowledged.schemaNodes },
          recordScope: acknowledged.recordScope,
        }),
      },
      {
        initialDraft: { recordDescription: acknowledged.recordDescription, schemaNodes: acknowledged.schemaNodes },
        initialRevisionNumber: 2,
      },
    )
  }

  it('uses the native picker for the same guided trial without creating a web file input', () => {
    const pickDocuments = vi.fn()
    const shown = { ...project(), pickDocuments }
    renderChat({ schema: schemaWithSavedRevision(), recordScope: { value: 'records', onChange: vi.fn() }, project: shown })
    fireEvent.click(screen.getByRole('button', { name: /No, try it on more documents/ }))
    expect(screen.queryByTestId('chat-upload')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Upload documents/ }))
    expect(pickDocuments).toHaveBeenCalledExactlyOnceWith()
    expect(shown.addDocuments).not.toHaveBeenCalled()
  })

  it('asks whether the template is good for batch extraction; no tries it on more documents, uploaded or ticked, then asks again', () => {
    const shown = project()
    renderChat({ schema: schemaWithSavedRevision(), recordScope: { value: 'records', onChange: vi.fn() }, project: shown })
    const approval = screen.getByRole('region', { name: 'Approve template' })
    expect(within(approval).getByText(/Is this template good for batch extraction\?/)).toBeInTheDocument()
    fireEvent.click(within(approval).getByRole('button', { name: /No, try it on more documents/ }))
    const trial = screen.getByRole('region', { name: 'Try template on more documents' })
    expect(within(trial).getByRole('checkbox', { name: /c\.pdf/ })).toBeChecked()
    // Another document of the project goes on with the trial.
    cleanup()
    renderChat({ schema: schemaWithSavedRevision(), recordScope: { value: 'records', onChange: vi.fn() }, project: shown })
    expect(screen.getByRole('region', { name: 'Try template on more documents' })).toBeInTheDocument()
    // Upload opens the file picker; the files chosen go to the project.
    const file = new File(['%PDF'], 'd.pdf', { type: 'application/pdf' })
    fireEvent.change(screen.getByTestId('chat-upload'), { target: { files: [file] } })
    expect(shown.addDocuments).toHaveBeenCalledExactlyOnceWith([file])
    fireEvent.click(within(screen.getByRole('region', { name: 'Try template on more documents' })).getByRole('button', { name: /Try on 1 document/ }))
    expect(shown.start).toHaveBeenCalledExactlyOnceWith('pilot', ['c'])
    // Started: the approval asks again once the trial is reviewed.
    expect(screen.getByRole('region', { name: 'Approve template' })).toBeInTheDocument()
  })

  it('approves on yes, and once approved points to the project page', () => {
    const shown = project()
    renderChat({ recordScope: { value: 'records', onChange: vi.fn() }, project: shown })
    fireEvent.click(within(screen.getByRole('region', { name: 'Approve template' })).getByRole('button', { name: 'Yes' }))
    expect(shown.approve).toHaveBeenCalledOnce()
    cleanup()
    const approved = { ...shown, guide: { ...shown.guide, summary: { ...shown.guide.summary, phase: 'batch' as const, schemaStabilised: true } } }
    renderChat({ recordScope: { value: 'records', onChange: vi.fn() }, project: approved })
    fireEvent.click(within(screen.getByRole('region', { name: 'Batch extraction' })).getByRole('button', { name: /Open project page/ }))
    expect(shown.openProject).toHaveBeenCalledOnce()
  })

  it('tells Results the next document to review while this one waits, and opens it', () => {
    const shown = project()
    const waiting = (id: string) => ({ ...member(id), currentReview: null })
    const guide = { ...shown.guide, batches: [{ ...shown.guide.batches[0]!, members: [waiting('a'), waiting('b')] }] }
    const onReviewFollowing = vi.fn()
    renderChat({ recordScope: { value: 'records', onChange: vi.fn() }, project: { ...shown, guide }, onReviewFollowing })
    expect(onReviewFollowing).toHaveBeenLastCalledWith({ name: 'b.pdf', open: expect.any(Function) })
    onReviewFollowing.mock.lastCall![0].open()
    expect(shown.open).toHaveBeenCalledExactlyOnceWith({ sourceDocumentId: 'b', extractionId: 'extraction-b', batchExtractionId: 'trial-1' })
  })

  it('goes back to the approval from the trial on more documents', () => {
    renderChat({ recordScope: { value: 'records', onChange: vi.fn() }, project: project() })
    fireEvent.click(within(screen.getByRole('region', { name: 'Approve template' })).getByRole('button', { name: /No, try it on more documents/ }))
    fireEvent.click(within(screen.getByRole('region', { name: 'Try template on more documents' })).getByRole('button', { name: /Back to the approval/ }))
    expect(screen.getByRole('region', { name: 'Approve template' })).toBeInTheDocument()
  })
})

describe('changes to the results (ADR 0035)', () => {
  const PROPOSAL = {
    extractionId: 'extraction-1', snapshotVersion: 3, reply: null, dropped: [],
    corrections: [
      { valueId: 'v-year', label: 'Record 3 · year', action: 'EDITED' as const, current: 1845, value: 1854, expectedRevision: 0, reason: null },
      { valueId: 'v-name', label: 'Record 3 · name', action: 'REJECTED' as const, current: 'Ane', expectedRevision: 1, reason: null },
    ],
  }
  function corrections(overrides: Partial<ResultCorrections> = {}): ResultCorrections {
    return { pending: null, busy: null, propose: vi.fn(async () => {}), save: vi.fn(async () => {}),
      discard: vi.fn(), stop: vi.fn(), ...overrides }
  }
  const schema = schemaWithFields()
  const props = { schema, sourceDocumentName: 'letters.pdf', latest: null, onShowView: vi.fn(), recordScope: { value: 'document' as const, onChange: vi.fn() } }
  function Heard({ heard, results }: { heard: HeardRequest | null; results: ResultCorrections | null }) {
    const chat = useSchemaChat({ schema })
    return <RailChat {...props} corrections={results} chat={{ ...chat, heard, clearHeard: vi.fn() }} />
  }
  const said = { message: 'The year of record 3 is 1854', history: [{ role: 'user' as const, text: 'Run it' }] }

  it('sends a message with where it was said: the view looked at, and whether a result can be changed (ADR 0040)', () => {
    const send = vi.fn(async () => {})
    function Where(shown: { resultsShown?: boolean; templateShown?: boolean; available: boolean }) {
      const chat = useSchemaChat({ schema })
      return <RailChat {...props} mode={shown.resultsShown || shown.templateShown ? 'step' : 'full'} resultsShown={shown.resultsShown} templateShown={shown.templateShown}
        corrections={corrections({ available: shown.available })} chat={{ ...chat, send }} />
    }
    const say = (text: string) => {
      const input = screen.getByRole('textbox', { name: /^Describe a change/ })
      fireEvent.change(input, { target: { value: text } })
      fireEvent.keyDown(input, { key: 'Enter' })
    }
    const view = render(<Where resultsShown available />)
    say('The date is wrong')
    view.rerender(<Where templateShown available />)
    say('The date is wrong')
    view.rerender(<Where available={false} />)
    say('The date is wrong')
    expect(send.mock.calls.map(call => (call as unknown[])[2])).toEqual([
      { view: 'results', results: true }, { view: 'template', results: true }, { view: 'chat', results: false }])
  })

  it('says in the composer that a message can change the results shown as well as the template', () => {
    const view = render(<Heard heard={null} results={corrections({ available: true })} />)
    expect(screen.getByPlaceholderText('Describe a change to the results or the template…')).toBeInTheDocument()
    view.rerender(<Heard heard={null} results={corrections({ available: false })} />)
    expect(screen.getByPlaceholderText('Describe a change to the template…')).toBeInTheDocument()
  })

  it('proposes the changes a message asked for on the result shown, and says when there is none', () => {
    const results = corrections()
    const view = render(<Heard heard={null} results={results} />)
    view.rerender(<Heard heard={{ action: 'correct', offer: null, said }} results={results} />)
    expect(results.propose).toHaveBeenCalledExactlyOnceWith(said.message, said.history, 'chat')
    view.rerender(<Heard heard={{ action: 'correct', offer: null, said }} results={null} />)
    expect(screen.getByText(NO_RESULTS_REPLY)).toBeInTheDocument()
  })

  it('counts the proposed changes, which Results shows on their values, and saves or discards them', () => {
    const results = corrections({ pending: { request: 1, proposal: PROPOSAL } })
    render(<Heard heard={null} results={results} />)
    const step = screen.getByRole('region', { name: 'Change results' })
    expect(within(step).getByText('Save 2 changes?')).toBeVisible()
    expect(within(step).queryByText(/→/)).not.toBeInTheDocument()
    fireEvent.click(within(step).getByRole('button', { name: /^Save/ }))
    expect(results.save).toHaveBeenCalledOnce()
    fireEvent.click(within(step).getByRole('button', { name: /Discard/ }))
    expect(results.discard).toHaveBeenCalledOnce()
    fireEvent.keyDown(step, { key: 'Escape' })
    expect(results.discard).toHaveBeenCalledTimes(2)
  })

  it('applies a template change for a request to change results and extracts again in one choice, and runs nothing when Apply is refused', () => {
    const start = vi.fn()
    function Rerun({ applies }: { applies: boolean }) {
      const chat = useSchemaChat({ schema })
      const pending = { changes: [{ id: 'parish', kind: 'added', outcome: 'ok' }] } as unknown as NonNullable<typeof chat.proposalReview.pending>
      return <RailChat {...props} run={{ start, available: true, unavailableReason: null }} corrections={null}
        chat={{ ...chat, proposalReruns: true, apply: () => applies, proposalReview: { ...chat.proposalReview, pending, canApply: true } }} />
    }
    const view = render(<Rerun applies={false} />)
    const step = screen.getByRole('region', { name: 'Proposed template change' })
    expect(within(step).getByText('Apply these changes and extract again?')).toBeVisible()
    fireEvent.click(within(step).getByRole('button', { name: /Apply and extract again/ }))
    expect(start).not.toHaveBeenCalled()
    view.rerender(<Rerun applies />)
    fireEvent.click(within(screen.getByRole('region', { name: 'Proposed template change' })).getByRole('button', { name: /Apply and extract again/ }))
    expect(start).toHaveBeenCalledOnce()
  })

  it('saves the changes on a "yes" said beside them', () => {
    const results = corrections({ pending: { request: 4, proposal: PROPOSAL } })
    const view = render(<Heard heard={null} results={results} />)
    const card = { key: 'correct:4', title: 'Change results', options: [] }
    view.rerender(<Heard heard={{ action: 'confirm', offer: { card, picked: [] } }} results={results} />)
    expect(results.save).toHaveBeenCalledOnce()
  })

  it('offers a new run for what the template holds but no value can take, after the changes, and runs on a choice or a "yes" (ADR 0042)', () => {
    const start = vi.fn()
    function Offered({ results, heard = null, available = true }: { results: ResultCorrections; heard?: HeardRequest | null; available?: boolean }) {
      const chat = useSchemaChat({ schema })
      return <RailChat {...props} run={{ start, available, unavailableReason: available ? null : 'Another extraction is running.' }}
        corrections={results} chat={{ ...chat, heard, clearHeard: vi.fn() }} />
    }
    const rerun = { request: 2, reason: 'Record 12 is not in the results.' }
    // The changes lead; the run waits behind them.
    const view = render(<Offered results={corrections({ pending: { request: 1, proposal: PROPOSAL }, rerun, dismissRerun: vi.fn() })} />)
    expect(screen.getByRole('region', { name: 'Change results' })).toBeInTheDocument()
    const results = corrections({ rerun, dismissRerun: vi.fn() })
    view.rerender(<Offered results={results} />)
    const step = screen.getByRole('region', { name: 'Run extraction again' })
    expect(within(step).getByText('The template can hold this, but the results have no value to change for it. Run the extraction again?')).toBeVisible()
    expect(within(step).getByText('Record 12 is not in the results.')).toBeVisible()
    fireEvent.click(within(step).getByRole('button', { name: /Re-run extraction/ }))
    expect(start).toHaveBeenCalledOnce()
    expect(results.dismissRerun).toHaveBeenCalledOnce()
    // A "yes" beside it runs as well.
    const again = corrections({ rerun: { ...rerun, request: 3 }, dismissRerun: vi.fn() })
    view.rerender(<Offered results={again} />)
    const card = { key: 'rerun-offer:3', title: 'Run extraction again',
      options: [{ action: 'run' as const, label: 'Re-run extraction', tone: 'positive' as const }] }
    const extraction = { revisionId: schema.snapshot().extractableSchemaRevisionId, draftVersion: schema.snapshot().draftVersion }
    view.rerender(<Offered results={again} heard={{ action: 'confirm', offer: { card, picked: [], extraction } }} />)
    expect(start).toHaveBeenCalledTimes(2)
    cleanup()
    // A run that cannot start says why.
    render(<Offered results={corrections({ rerun: { ...rerun, request: 4 }, dismissRerun: vi.fn() })} available={false} />)
    const blocked = screen.getByRole('region', { name: 'Run extraction again' })
    expect(within(blocked).getByText('Another extraction is running.')).toBeVisible()
    expect(within(blocked).getByRole('button', { name: /Re-run extraction/ })).toBeDisabled()
  })
})

describe('auto-resize chat composers (#490)', () => {
  function setBoxHeight(element: HTMLElement, clientHeight: number, scrollHeight = clientHeight) {
    Object.defineProperty(element, 'clientHeight', { configurable: true, value: clientHeight })
    Object.defineProperty(element, 'scrollHeight', { configurable: true, value: scrollHeight })
  }

  it('allows multi-line input with Shift+Enter and submits and clears on Enter', () => {
    const send = vi.fn()
    function Composer() {
      const chat = useSchemaChat({ schema: schemaWithFields() })
      return <RailChat schema={schemaWithFields()} sourceDocumentName="letters.pdf" latest={null} onShowView={vi.fn()}
        chat={{ ...chat, send: async (...args) => { send(...args); chat.setInput('') } }} />
    }
    render(<Composer />)
    const input = screen.getByPlaceholderText('Describe a change to the template…') as HTMLTextAreaElement
    expect(input.rows).toBe(1)

    fireEvent.change(input, { target: { value: 'Line 1\nLine 2' } })
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    expect(send).not.toHaveBeenCalled()

    fireEvent.keyDown(input, { key: 'Enter' })
    expect(send).toHaveBeenCalledOnce()
    expect(input).toHaveValue('')
  })

  it('ignores Enter during IME composition (isComposing and keyCode 229) across all composers', () => {
    // 1. RailChat preSchema (in StepCardView and standalone)
    const schema = createSchemaEditorController(testSchemaPersistence())
    const view = render(<Harness schema={schema} sourceDocumentName="letters.pdf" latest={null} onShowView={vi.fn()} onGenerate={vi.fn()} />)
    const preInput = screen.getByRole('textbox')
    fireEvent.change(preInput, { target: { value: 'Focus on names' } })
    fireEvent.keyDown(preInput, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(preInput, { key: 'Enter', keyCode: 229 })
    expect(preInput).toHaveValue('Focus on names')
    fireEvent.keyDown(preInput, { key: 'Enter' })
    expect(screen.getByRole('textbox')).toHaveValue('')
    expect(screen.getByText('Focus on names')).toBeInTheDocument()

    // 2. RailChat template editing
    const send = vi.fn(async () => {})
    function EditComposer() {
      const chat = useSchemaChat({ schema: schemaWithFields() })
      return <RailChat schema={schemaWithFields()} sourceDocumentName="letters.pdf" latest={null} onShowView={vi.fn()}
        chat={{ ...chat, send }} />
    }
    view.rerender(<EditComposer />)
    const editInput = screen.getByPlaceholderText('Describe a change to the template…')
    fireEvent.change(editInput, { target: { value: 'Add date' } })
    fireEvent.keyDown(editInput, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(editInput, { key: 'Enter', keyCode: 229 })
    expect(send).not.toHaveBeenCalled()
    fireEvent.keyDown(editInput, { key: 'Enter' })
    expect(send).toHaveBeenCalledOnce()

    // 3. SchemaConversation
    send.mockClear()
    function SchemaConv() {
      const chat = useSchemaChat({ schema: schemaWithFields() })
      return <SchemaConversation chat={{ ...chat, drawerOpen: true, send }} />
    }
    cleanup()
    render(<SchemaConv />)
    const convInput = screen.getByPlaceholderText('Describe a change to the template…')
    fireEvent.change(convInput, { target: { value: 'Add place' } })
    fireEvent.keyDown(convInput, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(convInput, { key: 'Enter', keyCode: 229 })
    expect(send).not.toHaveBeenCalled()
    fireEvent.keyDown(convInput, { key: 'Enter' })
    expect(send).toHaveBeenCalledOnce()
  })

  it('gives Send and Stop matching dimensions and SVG glyphs in both StepCardView and ChatDrawer', () => {
    const schema = schemaWithFields()
    function Busy({ loading, inCard }: { loading: boolean; inCard: boolean }) {
      const chat = useSchemaChat({ schema })
      return <RailChat schema={schema} sourceDocumentName="letters.pdf" latest={null} onShowView={vi.fn()}
        recordScope={inCard ? { value: 'records', onChange: vi.fn() } : undefined}
        run={inCard ? { start: vi.fn(), available: true, unavailableReason: null } : null}
        chat={{ ...chat, loading }} />
    }
    // In StepCardView (sayInCard -> size-7)
    const view = render(<Busy loading={false} inCard />)
    const cardSend = screen.getByRole('button', { name: 'Send' })
    expect(cardSend.className).toContain('size-7')
    expect(cardSend.querySelector('svg')).not.toBeNull()
    expect(cardSend.textContent).toBe('')
    view.rerender(<Busy loading inCard />)
    const cardStop = screen.getByRole('button', { name: 'Stop template edit request' })
    expect(cardStop.className).toContain('size-7')
    expect(cardStop.querySelector('svg')).not.toBeNull()
    expect(cardStop.textContent).toBe('')

    // In ChatDrawer (h-9 w-10)
    view.rerender(<Busy loading={false} inCard={false} />)
    const drawerSend = screen.getByRole('button', { name: 'Send' })
    expect(drawerSend.className).toContain('h-9 w-10')
    expect(drawerSend.querySelector('svg')).not.toBeNull()
    expect(drawerSend.textContent).toBe('')
    view.rerender(<Busy loading inCard={false} />)
    const drawerStop = screen.getByRole('button', { name: 'Stop template edit request' })
    expect(drawerStop.className).toContain('h-9 w-10')
    expect(drawerStop.querySelector('svg')).not.toBeNull()
    expect(drawerStop.textContent).toBe('')

    // SchemaConversation Stop parity (h-9 w-10 + StopGlyph)
    cleanup()
    function BusySchemaConversation() {
      const chat = useSchemaChat({ schema })
      return <SchemaConversation chat={{ ...chat, drawerOpen: true, loading: true }} />
    }
    render(<BusySchemaConversation />)
    const convStop = screen.getByRole('button', { name: 'Stop template edit request' })
    expect(convStop.className).toContain('h-9 w-10')
    expect(convStop.querySelector('svg')).not.toBeNull()
    expect(convStop.textContent).toBe('')
  })

  it('keeps the transcript anchored to bottom within 24px on growth, preserves scrollTop when scrolled up, and calls scrollIntoView in StepCardView', () => {
    const schema = schemaWithFields()
    const view = render(<Harness schema={schema} sourceDocumentName="letters.pdf" latest={null} onShowView={vi.fn()} />)
    const transcript = screen.getByRole('region', { name: 'Conversation' }).querySelector('.overflow-y-auto') as HTMLElement
    const input = screen.getByPlaceholderText('Describe a change to the template…') as HTMLTextAreaElement

    // Establish initial 1-row height, then grow near bottom (within 24px -> anchors to bottom)
    setBoxHeight(input, 36)
    fireEvent.change(input, { target: { value: 'a' } })
    Object.defineProperty(transcript, 'scrollHeight', { configurable: true, value: 500 })
    Object.defineProperty(transcript, 'clientHeight', { configurable: true, value: 200 })
    transcript.scrollTop = 285
    setBoxHeight(input, 56)
    fireEvent.change(input, { target: { value: 'a\nb' } })
    expect(transcript.scrollTop).toBe(500)

    // Scrolled up (> 24px from bottom -> preserves scrollTop)
    transcript.scrollTop = 100
    setBoxHeight(input, 76)
    fireEvent.change(input, { target: { value: 'a\nb\nc' } })
    expect(transcript.scrollTop).toBe(100)

    // In StepCardView, calls scrollIntoView({ block: 'nearest' }) on growth
    view.rerender(<Harness schema={schema} sourceDocumentName="letters.pdf" latest={null} onShowView={vi.fn()}
      recordScope={{ value: 'records', onChange: vi.fn() }} run={{ start: vi.fn(), available: true, unavailableReason: null }} />)
    const cardInput = screen.getByRole('textbox', { name: 'Something else? Say what to do instead…' }) as HTMLTextAreaElement
    setBoxHeight(cardInput, 28)
    fireEvent.change(cardInput, { target: { value: 'x' } })
    const scrollIntoView = vi.fn()
    cardInput.scrollIntoView = scrollIntoView
    setBoxHeight(cardInput, 48)
    fireEvent.change(cardInput, { target: { value: 'x\ny' } })
    expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: 'nearest' })
  })

  it('bounds an unfolded StepCardView with a viewport-relative max-height in step mode instead of an unresolved percentage', () => {
    const schema = schemaWithFields()
    const view = render(<Harness mode="full" schema={schema} sourceDocumentName="letters.pdf" latest={null} onShowView={vi.fn()}
      recordScope={{ value: null, onChange: vi.fn() }} />)
    const fullCard = screen.getByRole('region', { name: 'One record or many?' })
    expect(fullCard.className).toContain('max-h-[60%]')
    expect(fullCard.className).toContain('overflow-y-auto')
    expect(fullCard.className).toContain('shrink-0')

    view.rerender(<Harness mode="step" schema={schema} sourceDocumentName="letters.pdf" latest={null} onShowView={vi.fn()}
      recordScope={{ value: null, onChange: vi.fn() }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Show the One record or many? step' }))
    const stepCard = screen.getByRole('region', { name: 'One record or many?' })
    expect(stepCard.className).toContain('max-h-[25dvh]')
    expect(stepCard.className).not.toContain('max-h-[60%]')
    expect(stepCard.className).toContain('overflow-y-auto')
    expect(stepCard.className).toContain('shrink-0')
  })
})

describe('Issue #491 RailChat disabled composer hints and recovery actions', () => {
  it('disables the composer with specific hints for historical preview, conflict, and open edit', async () => {
    const revision1 = {
      schemaRevisionId: 'rev-1',
      extractionSchemaId: 'schema-1',
      revisionNumber: 1,
      recordDescription: 'One letter.',
      recordScope: 'document' as const,
      schemaNodes: [{ id: 'sender', name: 'sender', type: 'string' as const }],
      origin: 'suggestion' as const,
      createdAt: '2026-11-01T00:00:00.000Z',
      stabilisedAt: null,
    }
    const revision2 = {
      ...revision1,
      schemaRevisionId: 'rev-2',
      revisionNumber: 2,
    }
    const persistence = {
      ...testSchemaPersistence(),
      saveState: () => ({ status: 'saved' as const, acknowledged: revision2, draft: { recordDescription: revision2.recordDescription, schemaNodes: revision2.schemaNodes }, recordScope: 'document' as const }),
      getRevision: vi.fn(async () => revision1),
    }
    const schema = createSchemaEditorController(persistence, {
      initialDraft: { recordDescription: revision2.recordDescription, schemaNodes: revision2.schemaNodes },
      initialRevisionNumber: 2,
    })

    const onShowView = vi.fn()
    renderChat({ schema, onShowView, recordScope: { value: 'document', onChange: vi.fn() } })

    // 1. Open edit
    const inputHandle = schema.beginInput('description', 'editing', (v) => ({ recordDescription: v, schemaNodes: revision2.schemaNodes }))
    expect(await screen.findByPlaceholderText('Save or cancel the open template edit to continue.')).toBeDisabled()
    act(() => inputHandle.cancel())

    // 2. Historical preview
    await act(async () => {
      await schema.previewHistoricalRevision('rev-1')
    })
    expect(screen.getByPlaceholderText('Close the historical preview in Template to edit.')).toBeDisabled()
    expect(schema.snapshot().historicalPreview).not.toBeNull()
    act(() => schema.closeHistoricalPreview())
    expect(screen.getByPlaceholderText('Describe a change to the template…')).toBeEnabled()

    // 3. Conflict + recovery action in run step
    const conflictSchema = createSchemaEditorController({
      ...testSchemaPersistence(),
      saveState: () => ({
        status: 'conflict',
        acknowledged: revision1,
        draft: { recordDescription: revision1.recordDescription, schemaNodes: revision1.schemaNodes },
        recordScope: 'document',
        currentRevision: revision2,
      }),
      fetchCurrent: vi.fn(async () => ({ revision: revision2 })),
      reloadCurrent: vi.fn(() => revision2),
    }, {
      initialDraft: { recordDescription: revision1.recordDescription, schemaNodes: revision1.schemaNodes },
      initialRevisionNumber: 1,
    })
    cleanup()
    renderChat({ schema: conflictSchema, recordScope: { value: 'document', onChange: vi.fn() }, run: { start: vi.fn(), available: false, unavailableReason: 'The template changed elsewhere. Reload it first.' } })
    expect(screen.getByPlaceholderText('Reload the latest template to continue editing in chat.')).toBeDisabled()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Reload latest template' }))
    })
  })

  it('offers Compare with previous run on Results ready after a re-run without logging a step to chat', async () => {
    const onCompareWithPrevious = vi.fn()
    const onShowView = vi.fn()
    const schema = schemaWithFields()
    let latest: RailChatProps['latest'] = {
      extractionId: 'ext-new',
      previousExtractionId: 'ext-prev',
      schemaRevisionId: 'rev-1',
      status: 'RUNNING',
      progress: 'Reading',
      toCheck: null,
    }
    function LiveRerun() {
      const chat = useSchemaChat({ schema })
      return (
        <RailChat
          schema={schema}
          chat={chat}
          sourceDocumentName="letters.pdf"
          latest={latest}
          onShowView={onShowView}
          onCompareWithPrevious={onCompareWithPrevious}
        />
      )
    }

    const view = render(<LiveRerun />)
    latest = { ...latest, status: 'COMPLETED', progress: 'Completed', toCheck: 1 }
    view.rerender(<LiveRerun />)

    const card = await screen.findByRole('region', { name: 'Results ready' })
    const compareBtn = within(card).getByRole('button', { name: 'Compare with previous run' })
    fireEvent.click(compareBtn)

    expect(onCompareWithPrevious).toHaveBeenCalledExactlyOnceWith('ext-prev', 'ext-new')
    // Card remains visible just like Open Results and does not log a step line to transcript
    expect(screen.getByRole('region', { name: 'Results ready' })).toBeVisible()
    expect(screen.queryByText(/Results ready · Compare/)).not.toBeInTheDocument()
  })

  it('leaves a canceled restart independent of a later manual Stop', async () => {
    const def = { recordDescription: 'Letters', schemaNodes: [{ id: 'sender', name: 'sender', type: 'string' as const }] }
    const acknowledged = {
      schemaRevisionId: 'current-rev',
      extractionSchemaId: 'schema-1',
      revisionNumber: 2,
      recordScope: 'records' as const,
      origin: 'suggestion' as const,
      createdAt: '2026-11-11T00:00:00.000Z',
      stabilisedAt: null,
      ...def,
    }
    const saved: import('./schemaSaveCoordinator').SchemaSaveState = {
      status: 'saved',
      acknowledged: acknowledged as never,
      draft: def,
      recordScope: 'records',
    }
    const schema = createSchemaEditorController(
      {
        ...testSchemaPersistence(),
        saveState: () => saved,
      },
      { initialDraft: def },
    )
    const start = vi.fn()
    const stopConfirmation = Promise.withResolvers<boolean>()
    const restart = vi.fn(() => stopConfirmation.promise)
    const command = vi.fn()
    let latest: RailChatProps['latest'] = {
      extractionId: 'ext-old',
      schemaRevisionId: 'earlier-rev',
      status: 'PAUSED',
      progress: 'Paused',
      toCheck: null,
    }

    function Harness() {
      const chat = useSchemaChat({ schema })
      return (
        <RailChat
          schema={schema}
          chat={chat}
          sourceDocumentName="letters.pdf"
          recordScope={{ value: 'records', onChange: vi.fn() }}
          run={{ start, restart, available: true, unavailableReason: null }}
          control={{
            busy: false,
            continueBlocked: null,
            continueDescription: 'Continue',
            pauseDescription: 'Pause',
            command,
          }}
          latest={latest}
          onShowView={vi.fn()}
        />
      )
    }

    const view = render(<Harness />)
    // Choose "Run again with the current template", then cancel the stop confirmation (resolves false).
    fireEvent.click(within(screen.getByRole('region', { name: 'Extraction' })).getByRole('button', { name: /Run again with the current template/ }))
    expect(command).not.toHaveBeenCalled()
    expect(restart).toHaveBeenCalledOnce()
    await act(async () => {
      stopConfirmation.resolve(false)
      await stopConfirmation.promise
    })

    // Later ordinary Stop transitions extraction to STOPPED: MUST NOT auto-start a new extraction.
    command.mockImplementationOnce(() => Promise.resolve(true))
    fireEvent.click(within(screen.getByRole('region', { name: 'Extraction' })).getByRole('button', { name: /Stop/ }))
    latest = { ...latest, status: 'STOPPED' }
    view.rerender(<Harness />)
    expect(command).toHaveBeenCalledExactlyOnceWith('stop')
    expect(restart).toHaveBeenCalledOnce()
    expect(start).not.toHaveBeenCalled()
  })

  it('disables Clear conversation while a result-correction is active or visible, and re-enables/discards after dismissing via a question (ADR 0029 & Round 5 LOW #19)', async () => {
    const schema = schemaWithFields()
    const stop = vi.fn()
    const discard = vi.fn()
    const dismissRerun = vi.fn()
    let currentCorrections: ResultCorrections = {
      pending: null,
      busy: 'proposing',
      propose: vi.fn(async () => {}),
      save: vi.fn(async () => {}),
      discard,
      stop,
      available: true,
      rerun: { request: 1, reason: 'Missed record' },
      dismissRerun,
    }
    const clearConversation = vi.fn(async () => {})
    const mockSend = vi.fn(async () => {})

    function ClearHarness() {
      const chat = useSchemaChat({ schema })
      return (
        <RailChat
          schema={schema}
          chat={{
            ...chat,
            input: 'Why is record 2 missing?',
            send: mockSend,
            messages: [{ role: 'user', text: 'Fix record 1' }],
            clearConversation,
          }}
          sourceDocumentName="letters.pdf"
          corrections={currentCorrections}
          latest={null}
          onShowView={vi.fn()}
        />
      )
    }

    const view = render(<ClearHarness />)
    // While proposing, Clear conversation is disabled (ADR 0029).
    expect(screen.getByRole('button', { name: 'Clear conversation' })).toBeDisabled()

    // While a result-correction proposal is active/visible (Change results card awaiting Save or Discard),
    // Clear conversation MUST be disabled per ADR 0029:19.
    currentCorrections = {
      ...currentCorrections,
      busy: null,
      pending: {
        request: 1,
        proposal: {
          extractionId: 'ext-1',
          snapshotVersion: 1,
          reply: null,
          dropped: [],
          corrections: [{
            valueId: 'v-1',
            label: 'Record 1 · sender',
            action: 'EDITED',
            current: 'Old',
            value: 'New',
            expectedRevision: 0,
            reason: 'fix typo',
          }],
        },
      },
    }
    view.rerender(<ClearHarness />)
    expect(screen.getByRole('region', { name: 'Change results' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Clear conversation' })).toBeDisabled()

    // Sending an ordinary question from inside Change results dismisses the card, discards the stranded
    // proposal once settled without confirmation, and re-enables Clear conversation (no trap!).
    const step = screen.getByRole('region', { name: 'Change results' })
    await act(async () => {
      fireEvent.click(within(step).getByRole('button', { name: 'Send' }))
    })
    expect(mockSend).toHaveBeenCalledOnce()
    expect(discard).toHaveBeenCalledOnce()

    const clearBtn = screen.getByRole('button', { name: 'Clear conversation' })
    expect(clearBtn).not.toBeDisabled()
    fireEvent.click(clearBtn)
    const dialog = screen.getByRole('dialog', { name: 'Clear the conversation?' })
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Clear conversation' }))
    })
    expect(clearConversation).toHaveBeenCalledOnce()
    expect(stop).toHaveBeenCalled()
    expect(dismissRerun).toHaveBeenCalledOnce()
  })

  it('refuses to stop a halted extraction on Run again when run.restartUnavailableReason is set (MEDIUM #7)', () => {
    const def = { recordDescription: 'Letters', schemaNodes: [{ id: 'sender', name: 'sender', type: 'string' as const }] }
    const acknowledged = {
      schemaRevisionId: 'current-rev',
      extractionSchemaId: 'schema-1',
      revisionNumber: 2,
      recordScope: 'records' as const,
      origin: 'suggestion' as const,
      createdAt: '2026-11-11T00:00:00.000Z',
      stabilisedAt: null,
      ...def,
    }
    const saved: import('./schemaSaveCoordinator').SchemaSaveState = {
      status: 'saved',
      acknowledged: acknowledged as never,
      draft: def,
      recordScope: 'records',
    }
    const schema = createSchemaEditorController(
      { ...testSchemaPersistence(), saveState: () => saved },
      { initialDraft: def },
    )
    const command = vi.fn()
    const start = vi.fn()
    function BlockedRestartHarness() {
      const chat = useSchemaChat({ schema })
      return (
        <RailChat
          schema={schema}
          chat={chat}
          sourceDocumentName="letters.pdf"
          recordScope={{ value: 'records', onChange: vi.fn() }}
          run={{
            start,
            available: false,
            unavailableReason: 'Configure an extraction model first.',
            restartUnavailableReason: 'Configure an extraction model first.',
          }}
          control={{
            busy: false,
            continueBlocked: null,
            continueDescription: 'Continue',
            pauseDescription: 'Pause',
            command,
          }}
          latest={{ extractionId: 'ext-old', schemaRevisionId: 'earlier-rev', status: 'PAUSED', progress: 'Paused', toCheck: null }}
          onShowView={vi.fn()}
        />
      )
    }

    render(<BlockedRestartHarness />)
    const restartBtn = within(screen.getByRole('region', { name: 'Extraction' })).getByRole('button', { name: /Run again with the current template/ })
    expect(restartBtn).toBeDisabled()
    fireEvent.click(restartBtn)
    expect(command).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })

  it('does not invoke corrections.propose when the displayed Results snapshot advances during classification (MEDIUM #8)', () => {
    const schema = schemaWithFields()
    const propose = vi.fn(async () => {})
    const clearHeard = vi.fn()
    const appendMessage = vi.fn()
    let currentTarget: { extractionId: string; snapshotVersion: number | null } | null = { extractionId: 'ext-1', snapshotVersion: 2 }
    let heard: HeardRequest | null = null

    function SnapshotHarness() {
      const chat = useSchemaChat({ schema })
      return (
        <RailChat
          schema={schema}
          chat={{ ...chat, heard, clearHeard, appendMessage }}
          sourceDocumentName="letters.pdf"
          corrections={{
            pending: null,
            busy: null,
            propose,
            save: vi.fn(async () => {}),
            discard: vi.fn(),
            stop: vi.fn(),
            available: currentTarget !== null,
            target: currentTarget,
          }}
          latest={null}
          resultsShown
          onShowView={vi.fn()}
        />
      )
    }

    const view = render(<SnapshotHarness />)
    // Classification started while Results showed v1, but live Results has already advanced to v2.
    heard = {
      action: 'correct',
      offer: null,
      said: {
        message: 'Change record 3 to 1854',
        history: [],
        target: { extractionId: 'ext-1', snapshotVersion: 1 },
        view: 'results',
      },
    }
    view.rerender(<SnapshotHarness />)
    expect(propose).not.toHaveBeenCalled()
    expect(appendMessage).toHaveBeenCalledWith(expect.stringMatching(/results changed/i))

    // When target still matches v2, propose runs cleanly with the captured view.
    propose.mockClear()
    heard = {
      action: 'correct',
      offer: null,
      said: {
        message: 'Change record 3 to 1854',
        history: [],
        target: { extractionId: 'ext-1', snapshotVersion: 2 },
        view: 'results',
      },
    }
    view.rerender(<SnapshotHarness />)
    expect(propose).toHaveBeenCalledExactlyOnceWith('Change record 3 to 1854', [], 'results')
    currentTarget = null
    expect(currentTarget).toBeNull()
  })

  it('offers only Apply changes (not Apply and extract again) when proposalReruns is false after switching documents (Round 5 HIGH #4)', () => {
    const schema = schemaWithFields()
    const apply = vi.fn(() => true)
    const startRun = vi.fn()
    const pendingProposal: import('./useSchemaProposalReview').PendingSchemaProposal = {
      original: [{ id: 'sender', name: 'sender', type: 'string' }],
      nodes: [{ id: 'sender', name: 'sender', type: 'string' }, { id: 'parish', name: 'parish', type: 'string' }],
      reviewNodes: [{ id: 'sender', name: 'sender', type: 'string' }, { id: 'parish', name: 'parish', type: 'string' }],
      changes: [{
        id: 'parish',
        kind: 'added',
        before: null,
        after: { id: 'parish', name: 'parish', type: 'string' },
        outcome: 'applied',
      }],
      issues: [],
      workflowId: null,
      ownership: { validity: () => ({ ok: true }), apply: () => ({ ok: true }), release: () => {} },
    }

    function ProposalHarness({ reruns }: { reruns: boolean }) {
      const chat = useSchemaChat({ schema })
      return (
        <RailChat
          schema={schema}
          chat={{
            ...chat,
            proposalReruns: reruns,
            apply,
            proposalReview: { ...chat.proposalReview, pending: pendingProposal, canApply: true },
          }}
          sourceDocumentName="other.pdf"
          run={{ start: startRun, available: true, unavailableReason: null }}
          latest={null}
          onShowView={vi.fn()}
        />
      )
    }

    const view = render(<ProposalHarness reruns={false} />)
    const card = screen.getByRole('region', { name: 'Proposed template change' })
    expect(within(card).queryByRole('button', { name: /Apply and extract again/i })).not.toBeInTheDocument()
    fireEvent.click(within(card).getByRole('button', { name: /Apply changes/i }))
    expect(apply).toHaveBeenCalledOnce()
    expect(startRun).not.toHaveBeenCalled()
    view.unmount()
  })

  it('settles and discards a dismissed correction proposal sent via pre-template ask() after clearing the template (Round 6 MEDIUM #9)', async () => {
    const schema = schemaWithFields()
    await schema.reset()
    expect(schema.snapshot().view).toBe('empty')

    const discard = vi.fn()
    const askDeferred = Promise.withResolvers<void>()
    const mockAsk = vi.fn()
    const pendingCorrection: ResultCorrections = {
      pending: {
        request: 1,
        proposal: {
          extractionId: 'ext-1',
          snapshotVersion: 1,
          reply: null,
          dropped: [],
          corrections: [{
            valueId: 'v-1',
            label: 'Record 1 · sender',
            action: 'EDITED',
            current: 'Old',
            value: 'New',
            expectedRevision: 0,
            reason: 'fix typo',
          }],
        },
      },
      busy: null,
      propose: vi.fn(async () => {}),
      save: vi.fn(async () => {}),
      discard,
      stop: vi.fn(),
      available: true,
    }

    function ClearedCorrectionHarness() {
      const chat = useSchemaChat({ schema })
      const [askingState, setAskingState] = useState<string | null>(null)
      const [draftText, setDraftText] = useState('What is on page 2?')
      return (
        <RailChat
          schema={schema}
          chat={{
            ...chat,
            asking: askingState,
            ask: async () => {
              mockAsk()
              setAskingState(draftText)
              await askDeferred.promise
              setAskingState(null)
            },
            instructions: {
              ...chat.instructions,
              draft: draftText,
              setDraft: setDraftText,
            },
            messages: [{ role: 'user', text: 'Fix record 1' }],
          }}
          sourceDocumentName="letters.pdf"
          onGenerate={vi.fn()}
          corrections={pendingCorrection}
          latest={null}
          onShowView={vi.fn()}
        />
      )
    }

    const view = render(<ClearedCorrectionHarness />)
    const step = screen.getByRole('region', { name: 'Change results' })
    expect(screen.getByRole('button', { name: 'Clear conversation' })).toBeDisabled()

    // Submit an unrelated question through the Change results card while in pre-template (cleared) mode.
    await act(async () => {
      fireEvent.click(within(step).getByRole('button', { name: 'Send message' }))
    })
    expect(mockAsk).toHaveBeenCalledOnce()

    // While asking is in flight: proposal is not discarded prematurely and Clear stays disabled.
    expect(discard).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Clear conversation' })).toBeDisabled()

    // Once ask() finishes without confirming (asking returns to null, heard is null), proposal is discarded cleanly.
    await act(async () => {
      askDeferred.resolve()
      await askDeferred.promise
    })
    expect(discard).toHaveBeenCalledOnce()
    expect(screen.getByRole('button', { name: 'Clear conversation' })).not.toBeDisabled()
    view.unmount()
  })

  it('renders RailChat and WorkflowCard without throwing when an IPC-created WIP draft has duplicate sibling names (Round 6 MEDIUM #11)', () => {
    const dupNodes = [
      { id: 'f1', name: 'date', type: 'string' as const },
      { id: 'f2', name: 'date', type: 'string' as const },
    ]
    const dupRev = {
      schemaRevisionId: 'rev-dup',
      extractionSchemaId: 'schema-dup',
      revisionNumber: 1,
      origin: 'researcher-edit' as const,
      createdAt: '2026-10-05T00:00:00.000Z',
      recordDescription: 'Entries',
      recordScope: 'records' as const,
      schemaNodes: dupNodes,
      stabilisedAt: null,
    }
    const dupSchema = createSchemaEditorController(
      durableSchemaPersistence({
        projectContextId: 'project-1',
        initial: dupRev,
        debounceMs: 0,
        append: async () => dupRev,
        initialize: async () => dupRev,
        listRevisions: async () => [],
        getRevision: async () => dupRev,
      }),
      {
        initialDraft: { recordDescription: 'Entries', schemaNodes: dupNodes },
        initialRevisionNumber: 1,
        initialExtractableRevisionId: 'rev-dup',
      },
    )

    function DuplicateDraftHarness() {
      const chat = useSchemaChat({ schema: dupSchema })
      return (
        <>
          <WorkflowCard
            template={{ nodes: dupNodes, scope: 'records', approved: false }}
            sourceDocumentName="letters.pdf"
            onView={vi.fn()}
            actions={null}
          />
          <RailChat
            schema={dupSchema}
            chat={chat}
            sourceDocumentName="letters.pdf"
            executableBlocker="Give each field a different name before running the template."
            latest={null}
            onShowView={vi.fn()}
          />
        </>
      )
    }

    const view = render(<DuplicateDraftHarness />)
    expect(screen.getByRole('button', { name: /Open template: 2 fields/i })).toBeInTheDocument()
    view.unmount()
  })

  it('enforces PROJECT_CHAT_TEXT_LIMIT on SchemaInstructionsDrawer without native maxLength truncation so oversized pastes alert instead of silently truncating (Round 7 MEDIUM #10 + Round 8 LOW #13)', () => {
    const added: string[] = []
    function DrawerHarness() {
      const instructions = useSchemaInstructions({ onAdd: (item) => added.push(item.text) })
      return <SchemaInstructionsDrawer instructions={instructions} />
    }
    const view = render(<DrawerHarness />)
    const input = screen.getByPlaceholderText(/Add a generation instruction/i) as HTMLInputElement
    // LOW #13: native HTML maxLength MUST NOT be set, otherwise browsers silently truncate pasted text before React sees it.
    expect(input.getAttribute('maxlength')).toBeNull()

    // Entering/pasting > 20,000 characters shows an alert, disables submit, and refuses Enter without clearing or truncating.
    const oversized = 'a'.repeat(PROJECT_CHAT_TEXT_LIMIT + 1000)
    fireEvent.change(input, { target: { value: oversized } })
    expect(screen.getByRole('alert')).toHaveTextContent(/20,000 characters/)
    const submitBtn = screen.getByRole('button', { name: '↑' })
    expect(submitBtn).toBeDisabled()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(added).toEqual([])
    expect(input.value).toBe(oversized)

    // Shortening to exact limit allows clean submission with zero truncation.
    const exactLimit = 'b'.repeat(PROJECT_CHAT_TEXT_LIMIT)
    fireEvent.change(input, { target: { value: exactLimit } })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(submitBtn).not.toBeDisabled()
    fireEvent.click(submitBtn)
    expect(added).toEqual([exactLimit])
    view.unmount()
  })

  it('enforces maxMessageLength on the main chat composer (custom pre-schema and default post-schema limits) without clearing or truncating the draft (Round 8 LOW #14)', async () => {
    const emptySchema = createSchemaEditorController(testSchemaPersistence(), { initialDraft: null })
    const sentToChat: string[] = []
    const chatTransport: import('./useSchemaChat').SchemaChatTransport = {
      chat: vi.fn(async (_ctx, text) => {
        sentToChat.push(text)
        return { kind: 'instruction' as const }
      }),
      edit: vi.fn(async (_ctx, text) => {
        sentToChat.push(text)
        return { status: 'answered' as const, answer: 'OK' }
      }),
      cancelOperation: vi.fn(async () => {}),
    }

    function PreSchemaLimitHarness() {
      const chat = useSchemaChat({
        schema: emptySchema,
        sourceRepresentationId: 'src-rev-1',
        transport: chatTransport,
        maxMessageLength: 12_000,
      })
      return (
        <RailChat
          schema={emptySchema}
          chat={chat}
          sourceDocumentName="letters.pdf"
          onGenerate={vi.fn()}
          latest={null}
          onShowView={vi.fn()}
          maxMessageLength={12_000}
        />
      )
    }

    const preView = render(<PreSchemaLimitHarness />)
    const preInput = screen.getByRole('textbox') as HTMLTextAreaElement
    expect(preInput.getAttribute('maxlength')).toBeNull()
    const oversizedCustom = 'x'.repeat(12_500)
    fireEvent.change(preInput, { target: { value: oversizedCustom } })
    expect(screen.getByRole('alert')).toHaveTextContent(/12,000 characters/)
    const preSendBtn = screen.getByRole('button', { name: 'Send message' })
    expect(preSendBtn).toBeDisabled()
    fireEvent.keyDown(preInput, { key: 'Enter' })
    expect(sentToChat).toEqual([])
    expect(preInput.value).toBe(oversizedCustom)
    preView.unmount()

    // Post-schema default limit (PROJECT_CHAT_TEXT_LIMIT = 20,000) also blocks oversized input cleanly.
    const readySchema = schemaWithFields()
    function PostSchemaLimitHarness() {
      const chat = useSchemaChat({
        schema: readySchema,
        sourceRepresentationId: 'src-rev-1',
        transport: chatTransport,
      })
      return (
        <RailChat
          schema={readySchema}
          chat={chat}
          sourceDocumentName="letters.pdf"
          latest={null}
          onShowView={vi.fn()}
        />
      )
    }

    const postView = render(<PostSchemaLimitHarness />)
    const postInput = screen.getByRole('textbox') as HTMLTextAreaElement
    const oversizedWeb = 'y'.repeat(PROJECT_CHAT_TEXT_LIMIT + 1000)
    fireEvent.change(postInput, { target: { value: oversizedWeb } })
    expect(screen.getByRole('alert')).toHaveTextContent(/20,000 characters/)
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    fireEvent.keyDown(postInput, { key: 'Enter' })
    expect(sentToChat).toEqual([])
    expect(postInput.value).toBe(oversizedWeb)
    postView.unmount()
  })

  it('shows length alert and disables Send/Enter in SchemaConversation (Web BatchPreparation) when exceeding PROJECT_CHAT_TEXT_LIMIT (Round 9 LOW #8)', () => {
    const readySchema = schemaWithFields()
    const sent: string[] = []
    const chatTransport: import('./useSchemaChat').SchemaChatTransport = {
      chat: vi.fn(async (_ctx, text) => {
        sent.push(text)
        return { kind: 'instruction' as const }
      }),
      edit: vi.fn(async (_ctx, text) => {
        sent.push(text)
        return { status: 'answered' as const, answer: 'OK' }
      }),
      cancelOperation: vi.fn(async () => {}),
    }

    function BatchConversationHarness() {
      const chat = useSchemaChat({
        schema: readySchema,
        sourceRepresentationId: 'src-rev-1',
        transport: chatTransport,
      })
      return <SchemaConversation chat={chat} />
    }

    const view = render(<BatchConversationHarness />)
    const input = screen.getByRole('textbox') as HTMLTextAreaElement
    expect(input.getAttribute('maxlength')).toBeNull()
    const oversized = 'z'.repeat(PROJECT_CHAT_TEXT_LIMIT + 1)
    fireEvent.change(input, { target: { value: oversized } })
    expect(screen.getByRole('alert')).toHaveTextContent(/20,000 characters/)
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(sent).toEqual([])
    expect(input.value).toBe(oversized)
    view.unmount()
  })

  it('disables chat composer and blocks template/correction actions when viewing read-only Results (Round 10 MEDIUM #8)', () => {
    const readySchema = schemaWithFields()
    const mockSend = vi.fn(async () => {})
    const mockAsk = vi.fn(async () => {})
    const onRegenerate = vi.fn()
    const proposeCorrection = vi.fn(async () => {})
    const clearHeard = vi.fn()
    const appendMessage = vi.fn()
    let heard: HeardRequest | null = null

    function ReadOnlyReadyHarness() {
      const chat = useSchemaChat({ schema: readySchema })
      return (
        <RailChat
          schema={readySchema}
          chat={{
            ...chat,
            input: 'Add field date',
            send: mockSend,
            ask: mockAsk,
            heard,
            clearHeard,
            appendMessage,
          }}
          sourceDocumentName="letters.pdf"
          readOnly
          onRegenerate={onRegenerate}
          corrections={{
            pending: null,
            busy: null,
            propose: proposeCorrection,
            save: vi.fn(async () => {}),
            discard: vi.fn(),
            stop: vi.fn(),
            available: false,
            target: null,
          }}
          latest={null}
          onShowView={vi.fn()}
        />
      )
    }

    const readyView = render(<ReadOnlyReadyHarness />)
    const readyComposer = screen.getByRole('textbox') as HTMLTextAreaElement
    expect(readyComposer).toBeDisabled()
    expect(readyComposer.placeholder).toMatch(/Return to the latest results to edit in chat/i)
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    fireEvent.keyDown(readyComposer, { key: 'Enter' })
    expect(mockSend).not.toHaveBeenCalled()

    // Even if a late `heard` request arrives while readOnly, it MUST NOT open Regenerate or propose corrections.
    heard = { action: 'generate', offer: null }
    readyView.rerender(<ReadOnlyReadyHarness />)
    expect(onRegenerate).not.toHaveBeenCalled()
    expect(clearHeard).toHaveBeenCalled()

    heard = { action: 'correct', offer: null, said: { message: 'Fix record 1', history: [], view: 'results', target: null } }
    readyView.rerender(<ReadOnlyReadyHarness />)
    expect(proposeCorrection).not.toHaveBeenCalled()
    readyView.unmount()

    // Pre-schema mode ALSO disables composer and suppresses the Generate set-aside card when readOnly.
    const emptySchema = createSchemaEditorController(testSchemaPersistence(), { initialDraft: null })
    function ReadOnlyPreSchemaHarness() {
      const chat = useSchemaChat({ schema: emptySchema })
      return (
        <RailChat
          schema={emptySchema}
          chat={{ ...chat, ask: mockAsk }}
          sourceDocumentName="letters.pdf"
          onGenerate={vi.fn()}
          readOnly
          latest={null}
          onShowView={vi.fn()}
        />
      )
    }
    const preView = render(<ReadOnlyPreSchemaHarness />)
    const preComposer = screen.getByRole('textbox') as HTMLTextAreaElement
    expect(preComposer).toBeDisabled()
    expect(preComposer.placeholder).toMatch(/Return to the latest results to edit in chat/i)
    expect(screen.queryByRole('button', { name: /Generate template/i })).not.toBeInTheDocument()
    preView.unmount()
  })

  it('blocks in-flight chat-confirmed pilot/project extractions when readOnly becomes true (Round 11 #4)', () => {
    const schema = createSchemaEditorController(testSchemaPersistence(), {
      initialDraft: { recordDescription: 'Letters', schemaNodes: [{ id: 'f1', name: 'sender', type: 'string' }] },
      initialExtractableRevisionId: 'rev-1',
    })
    const startProject = vi.fn()
    const clearHeard = vi.fn()
    const appendMessage = vi.fn()
    const pilotOffer = {
      card: {
        key: 'pilot:rev-1:doc-1',
        title: 'Try on a few documents',
        question: 'Run a pilot on selected documents?',
        options: [{ label: 'Run trial', action: 'pilot' as const, tone: 'positive' as const, picks: true }],
      },
      picked: ['doc-2'],
    }
    let heard: ReturnType<typeof useSchemaChat>['heard'] = null

    function PilotReadOnlyHarness({ readOnly }: { readOnly: boolean }) {
      const chat = useSchemaChat({ schema })
      return (
        <RailChat
          schema={schema}
          chat={{ ...chat, heard, clearHeard, appendMessage }}
          sourceDocumentName="a.pdf"
          readOnly={readOnly}
          latest={{
            extractionId: 'ext-1',
            schemaRevisionId: 'rev-1',
            status: 'COMPLETED',
            progress: null,
            toCheck: 0,
          }}
          project={{
            guide: {
              summary: {
                extractedSourceDocumentCount: 1,
                reviewedSourceDocumentCount: 1,
                staleSourceDocumentCount: 0,
                extractionCount: 1,
                pendingExtractionSourceDocumentCount: 1,
                currentSchemaRevisionId: 'rev-1',
                schemaStabilised: false,
                currentSchemaRevisionReviewed: true,
                runningBatch: null,
                phase: 'pilot',
                lastActivityAt: '',
              },
              documents: [{ id: 'doc-1', name: 'a.pdf' }, { id: 'doc-2', name: 'b.pdf' }],
              currentDocumentId: 'doc-1',
              batches: [],
              latest: { extractions: [], reviewed: [], newest: [] },
              roundId: null,
              busy: false,
              error: null,
            },
            start: startProject,
            approve: vi.fn(),
            stopBatch: vi.fn(),
            open: vi.fn(),
            openProject: vi.fn(),
          }}
          onShowView={vi.fn()}
        />
      )
    }

    const view = render(<PilotReadOnlyHarness readOnly={false} />)
    // Switch to a read-only historical cut before the in-flight "yes" classification resolves.
    heard = { action: 'confirm', offer: pilotOffer }
    view.rerender(<PilotReadOnlyHarness readOnly={true} />)

    expect(clearHeard).toHaveBeenCalledOnce()
    expect(startProject).not.toHaveBeenCalled()
    expect(appendMessage).toHaveBeenCalledWith(expect.stringMatching(/Return to the latest results/i))
    view.unmount()
  })

  it('forwards correctionToken from heard.said into corrections.propose (Round 12 #1)', () => {
    const TOKEN = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const schema = createSchemaEditorController(testSchemaPersistence(), {
      initialDraft: { recordDescription: 'Letters', schemaNodes: [{ id: 'f1', name: 'sender', type: 'string' }] },
      initialExtractableRevisionId: 'rev-1',
    })
    const propose = vi.fn(async () => {})
    const clearHeard = vi.fn()
    const heard: ReturnType<typeof useSchemaChat>['heard'] = {
      action: 'correct',
      offer: null,
      said: {
        message: 'Fix record 1',
        history: [{ role: 'user', text: 'Earlier' }],
        view: 'results',
        target: { extractionId: 'ext-1', snapshotVersion: 1 },
        correctionToken: TOKEN,
      },
    }

    function TokenHarness() {
      const chat = useSchemaChat({ schema })
      return (
        <RailChat
          schema={schema}
          chat={{ ...chat, heard, clearHeard }}
          sourceDocumentName="a.pdf"
          corrections={{
            pending: null,
            busy: null,
            propose,
            save: vi.fn(async () => {}),
            discard: vi.fn(),
            stop: vi.fn(),
            available: true,
            target: { extractionId: 'ext-1', snapshotVersion: 1 },
          }}
          latest={null}
          onShowView={vi.fn()}
        />
      )
    }

    const view = render(<TokenHarness />)
    expect(propose).toHaveBeenCalledWith('Fix record 1', [{ role: 'user', text: 'Earlier' }], 'results', TOKEN)
    view.unmount()
  })

  it('forwards generateToken on chat-confirmed generation (and omits on manual Generate click) and displays recordDescription proposals (Round 15 #2 & #15)', () => {
    const GEN_TOKEN = 'abababab-abab-4aba-8aba-abababababab'
    const emptySchema = createSchemaEditorController(testSchemaPersistence(), {})
    const onGenerate = vi.fn()
    const clearHeard = vi.fn()
    const generateOffer = {
      card: {
        key: 'generate:0',
        title: 'Generate template',
        options: [{ action: 'generate' as const, label: 'Generate template', tone: 'positive' as const }],
      },
      picked: [],
    }

    function ConfirmGenHarness({ heard }: { heard: ReturnType<typeof useSchemaChat>['heard'] }) {
      const chat = useSchemaChat({ schema: emptySchema })
      return (
        <RailChat
          schema={emptySchema}
          chat={{ ...chat, heard, clearHeard }}
          sourceDocumentName="a.pdf"
          onGenerate={onGenerate}
          recordScope={{ value: 'records', onChange: vi.fn() }}
          latest={null}
          onShowView={vi.fn()}
        />
      )
    }

    // (a) Chat-confirmed "yes" forwards generateToken to onGenerate.
    const view1 = render(
      <ConfirmGenHarness heard={{ action: 'confirm', offer: generateOffer, generateToken: GEN_TOKEN }} />,
    )
    expect(onGenerate).toHaveBeenCalledExactlyOnceWith('', GEN_TOKEN)

    // (b) Manual click on the Generate template button omits generateToken (1 argument only).
    onGenerate.mockClear()
    fireEvent.click(screen.getByRole('button', { name: /Generate template/i }))
    expect(onGenerate).toHaveBeenCalledExactlyOnceWith('')
    view1.unmount()

    // (c) #15: Record-description-only proposal displays description summary and enables Apply changes.
    const editedSchema = createSchemaEditorController(testSchemaPersistence(), {
      initialDraft: { recordDescription: 'Old description.', schemaNodes: [{ id: 'f1', name: 'title', type: 'string' }] },
      initialExtractableRevisionId: 'rev-1',
    })
    const pendingDescOnly = {
      nodes: [{ id: 'f1', name: 'title', type: 'string' as const }],
      reviewNodes: [{ id: 'f1', name: 'title', type: 'string' as const }],
      changes: [],
      issues: [],
      recordDescription: { before: 'Old description.', after: 'One household record.' },
      original: [{ id: 'f1', name: 'title', type: 'string' as const }],
      workflowId: null,
      ownership: editedSchema.markProposal(),
    }
    function DescProposalHarness() {
      const chat = useSchemaChat({ schema: editedSchema })
      return (
        <RailChat
          schema={editedSchema}
          chat={{
            ...chat,
            proposalReview: {
              ...chat.proposalReview,
              pending: pendingDescOnly,
              canApply: true,
              acceptedRecordDescription: true,
            },
          }}
          sourceDocumentName="a.pdf"
          latest={null}
          onShowView={vi.fn()}
        />
      )
    }
    const view2 = render(<DescProposalHarness />)
    const card = screen.getByRole('region', { name: 'Proposed template change' })
    expect(within(card).getByText(/record description updated/i)).toBeVisible()
    expect(within(card).getByText('One household record.')).toBeVisible()
    expect(within(card).getByRole('button', { name: /Apply changes/i })).toBeEnabled()
    view2.unmount()
  })

  it('forwards extractToken on chat-confirmed pilot, run, rerun-offer, and restart while omitting it on manual clicks (Round 16 #2)', async () => {
    const PILOT_TOKEN = '31313131-3131-4313-8313-313131313131'
    const RUN_TOKEN = '42424242-4242-4424-8424-424242424242'
    const RERUN_TOKEN = '53535353-5353-4535-8535-535353535353'
    const RESTART_TOKEN = '64646464-6464-4646-8646-646464646464'

    const def = { recordDescription: 'Letters', schemaNodes: [{ id: 'f1', name: 'sender', type: 'string' as const }] }
    const acknowledged = {
      schemaRevisionId: 'rev-1',
      extractionSchemaId: 'schema-1',
      revisionNumber: 1,
      recordScope: 'records' as const,
      origin: 'suggestion' as const,
      createdAt: '2026-11-11T00:00:00.000Z',
      stabilisedAt: null,
      ...def,
    }
    const saved: import('./schemaSaveCoordinator').SchemaSaveState = {
      status: 'saved',
      acknowledged: acknowledged as never,
      draft: def,
      recordScope: 'records',
    }
    const schema = createSchemaEditorController(
      { ...testSchemaPersistence(), saveState: () => saved },
      { initialDraft: def, initialRevisionNumber: 1, initialExtractableRevisionId: 'rev-1' },
    )

    // (a) Chat-confirmed "yes" on pilot forwards extractToken to project.start('pilot', ids, token);
    //     manual click on Try on 1 omits extractToken (2 args only).
    const startProject = vi.fn()
    const clearHeard = vi.fn()
    const extraction = { revisionId: schema.snapshot().extractableSchemaRevisionId, draftVersion: schema.snapshot().draftVersion }
    const pilotOffer = {
      extraction,
      card: {
        key: 'pilot:rev-1',
        title: 'Try template on a few documents',
        options: [{ action: 'pilot' as const, label: 'Try on {n}', tone: 'positive' as const, picks: true }],
      },
      picked: ['doc-2'],
    }
    const pilotProject: NonNullable<RailChatProps['project']> = {
      guide: {
        summary: {
          extractedSourceDocumentCount: 0,
          reviewedSourceDocumentCount: 0,
          staleSourceDocumentCount: 0,
          extractionCount: 0,
          pendingExtractionSourceDocumentCount: 2,
          currentSchemaRevisionId: 'rev-1',
          schemaStabilised: false,
          currentSchemaRevisionReviewed: false,
          runningBatch: null,
          phase: 'pilot',
          lastActivityAt: '',
        },
        documents: [{ id: 'doc-1', name: 'a.pdf' }, { id: 'doc-2', name: 'b.pdf' }],
        currentDocumentId: 'doc-1',
        batches: [],
        latest: { extractions: [], reviewed: [], newest: [] },
        roundId: null,
        busy: false,
        error: null,
      },
      start: startProject,
      approve: vi.fn(),
      stopBatch: vi.fn(),
      open: vi.fn(),
      openProject: vi.fn(),
    }
    function PilotHarness({ heard }: { heard: ReturnType<typeof useSchemaChat>['heard'] }) {
      const chat = useSchemaChat({ schema })
      return (
        <RailChat
          schema={schema}
          chat={{ ...chat, heard, clearHeard }}
          sourceDocumentName="a.pdf"
          recordScope={{ value: 'records', onChange: vi.fn() }}
          run={{ start: vi.fn(), available: true, unavailableReason: null }}
          project={pilotProject}
          latest={null}
          onShowView={vi.fn()}
        />
      )
    }
    const pilotView = render(
      <PilotHarness heard={{ action: 'confirm', offer: pilotOffer, extractToken: PILOT_TOKEN }} />,
    )
    expect(startProject).toHaveBeenCalledExactlyOnceWith('pilot', ['doc-2'], PILOT_TOKEN)

    startProject.mockClear()
    pilotView.rerender(<PilotHarness heard={null} />)
    fireEvent.click(screen.getByRole('button', { name: /Try on 2/i }))
    expect(startProject).toHaveBeenCalledExactlyOnceWith('pilot', ['doc-1', 'doc-2'])
    pilotView.unmount()

    // (b) Chat-confirmed "yes" on single Run extraction forwards extractToken to run.start(token);
    //     manual click omits extractToken (0 args).
    const startRun = vi.fn()
    const runOffer = {
      extraction,
      card: {
        key: 'run:first',
        title: 'Run extraction',
        options: [{ action: 'run' as const, label: 'Run extraction', tone: 'positive' as const }],
      },
      picked: [],
    }
    function RunHarness({ heard, rerun }: { heard: ReturnType<typeof useSchemaChat>['heard']; rerun?: { request: number; reason: string } | null }) {
      const chat = useSchemaChat({ schema })
      return (
        <RailChat
          schema={schema}
          chat={{ ...chat, heard, clearHeard }}
          sourceDocumentName="a.pdf"
          recordScope={{ value: 'records', onChange: vi.fn() }}
          run={{ start: startRun, available: true, unavailableReason: null }}
          corrections={rerun ? {
            pending: null,
            busy: null,
            propose: vi.fn(async () => {}),
            save: vi.fn(async () => {}),
            discard: vi.fn(),
            stop: vi.fn(),
            available: true,
            rerun,
            dismissRerun: vi.fn(),
          } : null}
          latest={null}
          onShowView={vi.fn()}
        />
      )
    }
    const runView = render(
      <RunHarness heard={{ action: 'confirm', offer: runOffer, extractToken: RUN_TOKEN }} />,
    )
    expect(startRun).toHaveBeenCalledExactlyOnceWith(RUN_TOKEN)

    startRun.mockClear()
    runView.rerender(<RunHarness heard={null} />)
    fireEvent.click(screen.getByRole('button', { name: /^Run extraction$/i }))
    expect(startRun).toHaveBeenCalledExactlyOnceWith()

    // (c) Chat-confirmed "yes" beside a rerun-offer card forwards extractToken to run.start(token).
    startRun.mockClear()
    const rerunOffer = {
      extraction,
      card: {
        key: 'rerun-offer:7',
        title: 'Run extraction again',
        options: [{ action: 'run' as const, label: 'Run extraction', tone: 'positive' as const }],
      },
      picked: [],
    }
    runView.rerender(
      <RunHarness
        rerun={{ request: 7, reason: 'Missed a record' }}
        heard={{ action: 'confirm', offer: rerunOffer, extractToken: RERUN_TOKEN }}
      />,
    )
    expect(startRun).toHaveBeenCalledExactlyOnceWith(RERUN_TOKEN)
    runView.unmount()

    // (d) Chat confirmation sends the extract token only to the atomic restart.
    const restartStart = vi.fn()
    const stopCommand = vi.fn(() => Promise.resolve(true))
    const rev2Ack = { ...acknowledged, schemaRevisionId: 'rev-2', revisionNumber: 2 }
    const rev2Saved: import('./schemaSaveCoordinator').SchemaSaveState = {
      status: 'saved',
      acknowledged: rev2Ack as never,
      draft: def,
      recordScope: 'records',
    }
    const rev2Schema = createSchemaEditorController(
      { ...testSchemaPersistence(), saveState: () => rev2Saved },
      { initialDraft: def, initialRevisionNumber: 2, initialExtractableRevisionId: 'rev-2' },
    )
    const restartOffer = {
      extraction: { revisionId: 'rev-2', draftVersion: rev2Schema.snapshot().draftVersion },
      card: {
        key: 'extraction:ext-old',
        title: 'Extraction',
        options: [{ action: 'restart' as const, label: 'Run again with the current template', tone: 'positive' as const }],
      },
      picked: [],
    }
    let restartLatest: RailChatProps['latest'] = {
      extractionId: 'ext-old',
      schemaRevisionId: 'rev-1',
      status: 'PAUSED',
      progress: 'Paused',
      toCheck: null,
    }
    function RestartHarness({ heard }: { heard: ReturnType<typeof useSchemaChat>['heard'] }) {
      const chat = useSchemaChat({ schema: rev2Schema })
      return (
        <RailChat
          schema={rev2Schema}
          chat={{ ...chat, heard, clearHeard }}
          sourceDocumentName="a.pdf"
          recordScope={{ value: 'records', onChange: vi.fn() }}
          run={{ start: vi.fn(), restart: restartStart, available: true, unavailableReason: null }}
          control={{
            busy: false,
            continueBlocked: null,
            continueDescription: 'Continue',
            pauseDescription: 'Pause',
            command: stopCommand,
          }}
          latest={restartLatest}
          onShowView={vi.fn()}
        />
      )
    }
    const restartView = render(
      <RestartHarness heard={{ action: 'confirm', offer: restartOffer, extractToken: RESTART_TOKEN }} />,
    )
    expect(stopCommand).not.toHaveBeenCalled()
    expect(restartStart).toHaveBeenCalledExactlyOnceWith(RESTART_TOKEN)
    restartLatest = { ...restartLatest, status: 'STOPPED' }
    restartView.rerender(<RestartHarness heard={null} />)
    expect(restartStart).toHaveBeenCalledExactlyOnceWith(RESTART_TOKEN)
    restartView.unmount()

    // (e) Chat-confirmed "yes" on apply-run proposal forwards extractToken to run.start(token)!
    const APPLY_RUN_TOKEN = '75757575-7575-4757-8757-757575757575'
    const applyRunStart = vi.fn()
    const applyFn = vi.fn(() => true)
    const pendingProposal: import('./useSchemaProposalReview').PendingSchemaProposal = {
      original: def.schemaNodes,
      nodes: [...def.schemaNodes, { id: 'f2', name: 'parish', type: 'string' }],
      reviewNodes: [...def.schemaNodes, { id: 'f2', name: 'parish', type: 'string' }],
      changes: [{
        id: 'f2',
        kind: 'added',
        before: null,
        after: { id: 'f2', name: 'parish', type: 'string' },
        outcome: 'applied',
      }],
      issues: [],
      workflowId: null,
      ownership: { validity: () => ({ ok: true }), apply: () => ({ ok: true }), release: () => {} },
    }
    const applyRunOffer = {
      extraction,
      card: {
        key: 'proposal',
        title: 'Proposed template change',
        options: [{ action: 'apply-run' as const, label: 'Apply and extract again', tone: 'positive' as const }],
      },
      picked: [],
    }
    function ApplyRunHarness({ heard }: { heard: ReturnType<typeof useSchemaChat>['heard'] }) {
      const chat = useSchemaChat({ schema })
      return (
        <RailChat
          schema={schema}
          chat={{
            ...chat,
            heard,
            clearHeard,
            proposalReruns: true,
            apply: applyFn,
            proposalReview: { ...chat.proposalReview, pending: pendingProposal, canApply: true },
          }}
          sourceDocumentName="a.pdf"
          recordScope={{ value: 'records', onChange: vi.fn() }}
          run={{ start: applyRunStart, available: true, unavailableReason: null }}
          latest={null}
          onShowView={vi.fn()}
        />
      )
    }
    const applyRunView = render(
      <ApplyRunHarness heard={{ action: 'confirm', offer: applyRunOffer, extractToken: APPLY_RUN_TOKEN }} />,
    )
    expect(applyFn).toHaveBeenCalledOnce()
    expect(applyRunStart).toHaveBeenCalledExactlyOnceWith(APPLY_RUN_TOKEN)
    applyRunView.unmount()
  })

  it('cannot stop a halted extraction when the host does not provide an atomic replacement', () => {
    const def = { recordDescription: 'Letters', schemaNodes: [{ id: 'f1', name: 'sender', type: 'string' as const }] }
    const rev2Ack = {
      schemaRevisionId: 'rev-2',
      extractionSchemaId: 'schema-B',
      revisionNumber: 1,
      recordScope: 'records' as const,
      origin: 'researcher-edit' as const,
      createdAt: '2026-11-11T00:00:00.000Z',
      stabilisedAt: null,
      ...def,
    }
    const saved: import('./schemaSaveCoordinator').SchemaSaveState = {
      status: 'saved',
      acknowledged: rev2Ack as never,
      draft: def,
      recordScope: 'records',
    }
    const schema = createSchemaEditorController(
      { ...testSchemaPersistence(), saveState: () => saved },
      { initialDraft: def, initialRevisionNumber: 1, initialExtractableRevisionId: 'rev-2' },
    )
    const startRun = vi.fn()
    const command = vi.fn()
    const latest: RailChatProps['latest'] = {
      extractionId: 'ext-template-A',
      schemaRevisionId: 'rev-A1',
      status: 'PAUSED',
      progress: 'Paused',
      toCheck: null,
    }
    function CrossTemplateHarness() {
      const chat = useSchemaChat({ schema })
      return (
        <RailChat
          schema={schema}
          chat={chat}
          sourceDocumentName="a.pdf"
          recordScope={{ value: 'records', onChange: vi.fn() }}
          run={{ start: startRun, available: true, unavailableReason: null }}
          control={{
            busy: false,
            continueBlocked: null,
            continueDescription: 'Continue',
            pauseDescription: 'Pause',
            command,
          }}
          latest={latest}
          onShowView={vi.fn()}
        />
      )
    }

    render(<CrossTemplateHarness />)
    const button = screen.getByRole('button', { name: /Run again with the current template/i })
    expect(button).toBeDisabled()
    fireEvent.click(button)
    expect(command).not.toHaveBeenCalled()
    expect(startRun).not.toHaveBeenCalled()
  })

  it('ignores Escape and hides/disables dismiss while an accepted correction batch is saving (Round 18 #12)', () => {
    const schema = schemaWithFields()
    const discard = vi.fn()
    const pendingCorrection: ResultCorrections = {
      pending: {
        request: 1,
        proposal: {
          extractionId: 'ext-1',
          snapshotVersion: 1,
          reply: null,
          dropped: [],
          corrections: [{
            valueId: 'v-1',
            label: 'Record 1 · sender',
            action: 'EDITED',
            current: 'Old',
            value: 'New',
            expectedRevision: 0,
            reason: 'fix typo',
          }],
        },
      },
      busy: 'saving',
      propose: vi.fn(async () => {}),
      save: vi.fn(async () => {}),
      discard,
      stop: vi.fn(),
      available: true,
    }
    function SavingCorrectionHarness() {
      const chat = useSchemaChat({ schema })
      return (
        <RailChat
          schema={schema}
          chat={chat}
          sourceDocumentName="letters.pdf"
          corrections={pendingCorrection}
          latest={null}
          onShowView={vi.fn()}
        />
      )
    }

    const view = render(<SavingCorrectionHarness />)
    const card = screen.getByRole('region', { name: 'Change results' })
    expect(within(card).getByRole('button', { name: /Save/i })).toBeDisabled()
    expect(within(card).getByRole('button', { name: /Discard/i })).toBeDisabled()
    // Dismiss close button must not be offered while saving, and pressing Escape must do nothing.
    expect(within(card).queryByRole('button', { name: /Not yet|Dismiss/i })).not.toBeInTheDocument()
    fireEvent.keyDown(card, { key: 'Escape' })
    expect(discard).not.toHaveBeenCalled()
    expect(screen.getByRole('region', { name: 'Change results' })).toBeVisible()
    view.unmount()
  })

  it('hides instruction and question removal controls in historical read-only Chat (Round 19 #11)', () => {
    const schema = schemaWithFields()
    const remove = vi.fn()
    function ReadOnlyTranscriptHarness({ readOnly }: { readOnly: boolean }) {
      const chat = useSchemaChat({ schema })
      return (
        <RailChat
          schema={schema}
          readOnly={readOnly}
          chat={{
            ...chat,
            messages: [
              { role: 'instruction', id: 'inst-1' },
              { role: 'instruction', id: 'q-1' },
            ],
            instructions: {
              ...chat.instructions,
              count: 1,
              items: [
                { id: 'inst-1', text: 'Focus on names and dates.' },
                { id: 'q-1', text: 'What century are these letters from?', answer: 'Nineteenth century.' },
              ],
              remove,
            },
          }}
          sourceDocumentName="letters.pdf"
          latest={null}
          onShowView={vi.fn()}
        />
      )
    }

    const view = render(<ReadOnlyTranscriptHarness readOnly />)
    expect(screen.getByText('Focus on names and dates.')).toBeInTheDocument()
    expect(screen.getByText('What century are these letters from?')).toBeInTheDocument()
    expect(screen.getByText('Nineteenth century.')).toBeInTheDocument()
    expect(screen.queryByTitle('Remove this instruction')).not.toBeInTheDocument()
    expect(screen.queryByTitle('Remove this question')).not.toBeInTheDocument()

    view.rerender(<ReadOnlyTranscriptHarness readOnly={false} />)
    fireEvent.click(screen.getByTitle('Remove this instruction'))
    fireEvent.click(screen.getByTitle('Remove this question'))
    expect(remove).toHaveBeenNthCalledWith(1, 'inst-1')
    expect(remove).toHaveBeenNthCalledWith(2, 'q-1')
    view.unmount()
  })

  it('keeps the pre-template chat composer usable when onGenerate is unavailable while hiding Generate actions (Round 20 #8)', () => {
    const emptySchema = createSchemaEditorController(testSchemaPersistence())
    const ask = vi.fn(async () => {})
    const appendMessage = vi.fn()
    const clearHeard = vi.fn()
    function ChatWithoutGenerator({ heard = null, readOnly = false }: { heard?: HeardRequest | null; readOnly?: boolean }) {
      const chat = useSchemaChat({ schema: emptySchema })
      return (
        <RailChat
          schema={emptySchema}
          chat={{ ...chat, ask, appendMessage, heard, clearHeard }}
          sourceDocumentName="letters.pdf"
          latest={null}
          onShowView={vi.fn()}
          onGenerate={undefined}
          readOnly={readOnly}
        />
      )
    }

    const view = render(<ChatWithoutGenerator />)
    // No Generate template step or folded Generate button is rendered without onGenerate.
    expect(screen.queryByRole('region', { name: 'Generate template' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Generate/i })).not.toBeInTheDocument()

    // Composer stays enabled so an independently working Chat provider can answer document questions!
    const input = screen.getByRole('textbox')
    expect(input).toBeEnabled()
    fireEvent.change(input, { target: { value: 'Who wrote these letters?' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(ask).toHaveBeenCalledOnce()

    // If a message asks to generate a template while onGenerate is unavailable, Chat replies clearly.
    view.rerender(<ChatWithoutGenerator heard={{ action: 'generate', offer: null }} />)
    expect(appendMessage).toHaveBeenCalledWith(expect.stringMatching(/Template generation is not available/i))

    // Read-only mode still disables the composer.
    view.rerender(<ChatWithoutGenerator readOnly />)
    expect(screen.getByRole('textbox')).toBeDisabled()
    view.unmount()
  })
})
