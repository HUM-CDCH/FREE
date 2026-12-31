// @vitest-environment jsdom
import { REFERENCE_ARTICLE } from 'extraction/extraction-method'
import { testSchemaPersistence } from './test/schemaPersistence'

import { useEffect, type ComponentProps } from 'react'
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { decodeParsedDocument } from 'extraction/parsed-document'
import rawDocument from './assets/parsed_document.v2.json'
import RightRail from './RightRail'
import { DurableResults } from './DurableResults'
import * as durableApi from './durableExtractionApi'
import * as schemaRevisionsApi from './schemaRevisions'
import { requestResultCorrections, requestSchemaEdit } from './api'
import { createSelectionChannel, type SelectionChannel } from './selectionChannel'
import type { ExtractionController } from './useExtraction'
import type { ExtractionInspection, RailView } from './RightRail'
import type { ExtractionAttempt } from '../shared/extraction.contract'
import type { ParsedEvidenceAnchor } from 'extraction/parsed-document'
import type { DurableReader } from './durableReader'
import type { CurrentResultSchema } from './resultSchema'
import {
  createSchemaEditorController,
  durableSchemaPersistence,
  type SchemaEditorController,
} from './currentSchemaRevision'
/** The chat's composer: its own hint, or the way past the step whose card carries it. */
const chatInput = () => screen.getByRole('textbox', { name: /^(Describe a change to the results or the template…|Describe a change to the template…|Something else\? Say what to do instead…|Or describe a change to the template…)$/ })

vi.mock('./DurableResults', () => ({ DurableResults: vi.fn(() => <p>Durable results</p>) }))
vi.mock('./api', async (importOriginal) => ({ ...await importOriginal<typeof import('./api')>(), requestSchemaEdit: vi.fn(), requestResultCorrections: vi.fn() }))
// A proposal the chat's corrections hold, set by a test; the hook is otherwise its own.
const proposal = vi.hoisted(() => ({ pending: null as unknown }))
vi.mock('./useResultCorrections', async (importOriginal) => {
  const real = await importOriginal<typeof import('./useResultCorrections')>()
  return { ...real, useResultCorrections: (options: Parameters<typeof real.useResultCorrections>[0]) => {
    const corrections = real.useResultCorrections(options)
    return proposal.pending ? { ...corrections, pending: proposal.pending as typeof corrections.pending } : corrections
  } }
})

afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
  vi.mocked(DurableResults).mockClear()
  vi.mocked(requestSchemaEdit).mockReset()
  vi.mocked(requestResultCorrections).mockReset()
  proposal.pending = null
})

const defaultController: ExtractionController = {
  attempt: null,
  admitting: false,
  canRun: true,
  retryAdmission: null,
  acceptDurableStatus: () => {},
  runExtraction: async () => null,
  monitorError: null,
  reconnect: () => {},
}

const defaultInspection: ExtractionInspection = {
  attempt: null,
  cut: null,
  readOnly: false,
  parsedDocument: null,
  reader: null,
}

const attempt = {
  extractionId: 'extraction-1', sourceDocumentId: 'document-1', sourceRepresentationRevisionId: 'source-1',
  schemaRevisionId: 'revision-1', strategy: 'ARTICLE', requestedModels: null, requestedSettings: { article: REFERENCE_ARTICLE },
  executionStatus: 'PAUSED', finalizedReview: null, batchExtractionId: null, createdAt: '2026-10-05T00:00:00.000Z',
} satisfies ExtractionAttempt

function testSchema(): SchemaEditorController {
  return createSchemaEditorController(
    testSchemaPersistence(),
    {
      initialDraft: {
        recordDescription: 'One record.',
        schemaNodes: [
          { id: 'title', name: 'title', type: 'string' },
          { id: 'gender', name: 'gender', type: 'string' },
        ],
      },
    },
  )
}
/** The rail, and `setOpen` to collapse or expand that same rail as its toggle (or "Review now") does. */
function renderRail({
  open = true,
  view = 'chat',
  onViewChange = vi.fn(),
  inspection = defaultInspection,
  extraction = defaultController,
  latestReader = null,
  currentSchemaRevision = null,
  schema = testSchema(),
  onSelectEvidence = vi.fn(),
  selection = createSelectionChannel(),
  documentHistory,
  onOpenExtraction,
  run = null,
  runUnavailableReason = null,
  control = null,
  project = null,
  onGenerateInstructions,
}: {
  open?: boolean
  view?: RailView
  onViewChange?: (view: RailView) => void
  inspection?: ExtractionInspection
  extraction?: ExtractionController
  latestReader?: DurableReader | null
  currentSchemaRevision?: CurrentResultSchema | null
  schema?: SchemaEditorController
  onSelectEvidence?: (anchor: ParsedEvidenceAnchor) => void
  selection?: SelectionChannel
  documentHistory?: ComponentProps<typeof RightRail>['documentHistory']
  onOpenExtraction?: ComponentProps<typeof RightRail>['onOpenExtraction']
  run?: ComponentProps<typeof RightRail>['run']
  runUnavailableReason?: string | null
  control?: ComponentProps<typeof RightRail>['control']
  project?: ComponentProps<typeof RightRail>['project']
  onGenerateInstructions?: (instruction: string) => void
} = {}) {
  const rail = (open: boolean) => (
    <RightRail
      open={open}
      onToggle={vi.fn()}
      view={view}
      onViewChange={onViewChange}
      schema={schema}
      onClearDraft={vi.fn()}
      extraction={extraction}
      inspection={inspection}
      latestReader={latestReader}
      currentSchemaRevision={currentSchemaRevision}
      sourceDocumentName="test.pdf"
      sourceRepresentationId="source-representation"
      onSelectEvidence={onSelectEvidence}
      selection={selection}
      documentHistory={documentHistory}
      onOpenExtraction={onOpenExtraction}
      recordScope={{ value: 'document', onChange: vi.fn() }}
      runUnavailableReason={runUnavailableReason}
      run={run}
      control={control}
      project={project}
      onGenerateInstructions={onGenerateInstructions}
    />
  )
  const rendered = render(rail(open))
  return { ...rendered, setOpen: (next: boolean) => { open = next; rendered.rerender(rail(open)) },
    setRun: (next: typeof run) => { run = next; rendered.rerender(rail(open)) },
    setView: (next: RailView) => { view = next; rendered.rerender(rail(open)) } }
}
const results = () => vi.mocked(DurableResults).mock.lastCall![0]

describe('RightRail Results', () => {
  it('passes the acknowledged template summary and labels retained results during a new admission',()=>{
    const currentSchemaRevision={schemaRevisionId:'revision-14',revisionNumber:14,recordScope:'document' as const}
    renderRail({view:'results',currentSchemaRevision,inspection:{...defaultInspection,attempt},
      extraction:{...defaultController,attempt,admitting:true}})
    expect(screen.getByText('A new extraction has not been acknowledged yet. These are previous results.')).toBeVisible()
    expect(results().currentSchema).toEqual(currentSchemaRevision)
    expect(results().controlled).toBe(true)
  })
  it('reviews every Extraction with the durable reader, at the live cut unless an explicit one is named', () => {
    const selection = createSelectionChannel()
    renderRail({ view: 'results', extraction: { ...defaultController, attempt }, selection })
    expect(screen.getByText('Durable results')).toBeVisible()
    expect(vi.mocked(DurableResults).mock.lastCall![0]).toMatchObject({ attempt, initialCut: null, readOnly: false })
    // The workspace's one channel, passed through.
    expect(vi.mocked(DurableResults).mock.lastCall![0].selection).toBe(selection)
    cleanup()
    const cut = { snapshotVersion: 1, feedbackVersion: 2 }
    renderRail({ view: 'results', inspection: { ...defaultInspection, attempt, cut, readOnly: true } })
    expect(vi.mocked(DurableResults).mock.lastCall![0]).toMatchObject({ attempt, initialCut: cut, readOnly: true })
  })

  it('shows the changes the chat proposes on their values in Results, opening Results unless it is shown', () => {
    const change = { valueId: 'value-1', label: 'Record 1 › year', action: 'EDITED', current: 1845, value: 1854, expectedRevision: 0, reason: null }
    proposal.pending = { request: 1, proposal: { extractionId: 'extraction-1', snapshotVersion: 1, corrections: [change], reply: null, dropped: [] } }
    const onViewChange = vi.fn()
    const { setView } = renderRail({ view: 'chat', onViewChange, extraction: { ...defaultController, attempt } })
    expect(onViewChange).toHaveBeenCalledExactlyOnceWith('results', 'extraction-1')
    setView('results')
    expect(results().proposed).toMatchObject({ key: 1, extractionId: 'extraction-1' })
    expect([...results().proposed!.changes]).toEqual([['value-1', change]])
    cleanup()
    // Already in Results: no view changes.
    onViewChange.mockClear()
    renderRail({ view: 'results', onViewChange, extraction: { ...defaultController, attempt } })
    expect(onViewChange).not.toHaveBeenCalled()
  })

  it('gives guidance and saved versions their own History view, only when there is an Extraction', () => {
    renderRail({ view: 'history' })
    expect(screen.queryByRole('button', { name: 'History' })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Project chat' })).toBeInTheDocument()
    cleanup()
    renderRail({ view: 'history', extraction: { ...defaultController, attempt } })
    expect(screen.getByRole('heading', { name: 'History' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'History' })).toContainElement(vi.mocked(DurableResults).mock.lastCall![0].historySlot as HTMLElement)
    expect(vi.mocked(DurableResults).mock.lastCall![0].historyShown).toBe(true)
  })

  it('puts the document History above the shown Extraction’s, told when it is visible', () => {
    const documentHistory = vi.fn((visible: boolean) => <p>Document history {String(visible)}</p>)
    renderRail({ view: 'history', extraction: { ...defaultController, attempt }, documentHistory })
    const panel = screen.getByRole('region', { name: 'History' })
    expect(panel.firstElementChild).toHaveTextContent('Document history true')
    expect(panel.lastElementChild).toBe(vi.mocked(DurableResults).mock.lastCall![0].historySlot)
    cleanup()
    renderRail({ view: 'results', extraction: { ...defaultController, attempt }, documentHistory })
    expect(documentHistory).toHaveBeenLastCalledWith(false, null, expect.any(Function))
    act(() => results().onDisplayedCut?.({
      extractionId: attempt.extractionId, snapshotVersion: 5, feedbackVersion: 0, readOnly: true, historical: true,
    }))
    expect(documentHistory).toHaveBeenLastCalledWith(false, { snapshotVersion: 5, feedbackVersion: 0 }, expect.any(Function))
  })

  it('keeps the document History when no Extraction is shown, e.g. all read an earlier source text', () => {
    renderRail({ view: 'history', documentHistory: (visible) => <p>Document history {String(visible)}</p> })
    expect(screen.getByRole('heading', { name: 'History' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'History' })).toHaveTextContent('Document history true')
    cleanup()
    renderRail({ view: 'history' })
    expect(screen.queryByRole('heading', { name: 'History' })).not.toBeInTheDocument()
  })

  it('says how to start when there is no Extraction, and offers Reconnect for an unanswered admission', () => {
    const reconnect = vi.fn()
    renderRail({ view: 'results', extraction: { ...defaultController, monitorError: 'Unable to update status. The extraction may still be running.', reconnect } })
    expect(screen.getByText('No results yet')).toBeVisible()
    expect(screen.getByText('The chat offers Run extraction as its next step.')).toBeVisible()
    expect(screen.getByRole('alert')).toHaveTextContent('may still be running')
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
    expect(reconnect).toHaveBeenCalledOnce()
    expect(DurableResults).not.toHaveBeenCalled()
  })

  it('sends Reconnect to the error\'s owner: admission while it is uncertain, else the latest reader', () => {
    const refresh = vi.fn(async () => {}), reconnect = vi.fn()
    const reading = { error: 'Extraction status is unavailable.' }
    const latestReader = { subscribe: () => () => {}, snapshot: () => reading, refresh } as unknown as DurableReader
    renderRail({ extraction: { ...defaultController, attempt, reconnect }, latestReader })
    expect(screen.getByRole('alert')).toHaveTextContent('Extraction status is unavailable.')
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
    expect(refresh).toHaveBeenCalledOnce()
    cleanup()
    renderRail({ extraction: { ...defaultController, attempt, reconnect, monitorError: 'Unable to update status.' }, latestReader })
    expect(screen.getByRole('alert')).toHaveTextContent('Unable to update status.')
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
    expect(reconnect).toHaveBeenCalledOnce()
    expect(refresh).toHaveBeenCalledOnce()
  })

  it('names the template and the shown Extraction\'s lifecycle under the chat, each opening its view and leading back', () => {
    const onViewChange = vi.fn()
    renderRail({ extraction: { ...defaultController, attempt }, onViewChange })
    const context = screen.getByRole('navigation', { name: 'Template and results' })
    fireEvent.click(within(context).getByRole('button', { name: 'Open results: paused · test.pdf' }))
    expect(onViewChange).toHaveBeenLastCalledWith('results')
    fireEvent.click(within(context).getByRole('button', { name: 'Open template: 2 fields · one record' }))
    expect(onViewChange).toHaveBeenLastCalledWith('schema')
    cleanup()
    renderRail({ view: 'schema', onViewChange })
    expect(screen.queryByRole('navigation', { name: 'Template and results' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Back to chat' }))
    expect(onViewChange).toHaveBeenLastCalledWith('chat')
  })
  it('keeps generating the template and running the extraction within reach on the workflow lines', () => {
    const onGenerateInstructions = vi.fn()
    const start = vi.fn()
    // No template yet: Generate leads; Run waits for the template and says so.
    renderRail({ schema: createSchemaEditorController(testSchemaPersistence()), onGenerateInstructions, run: { start, available: true } })
    const empty = within(screen.getByRole('navigation', { name: 'Template and results' }))
    fireEvent.click(empty.getByRole('button', { name: 'Generate the template from the document' }))
    expect(onGenerateInstructions).toHaveBeenCalledExactlyOnceWith('')
    expect(empty.getByRole('button', { name: 'Extract this document' })).toBeDisabled()
    expect(empty.getByRole('button', { name: 'Extract this document' })).toHaveAttribute('title', 'Extract this document: create the template first')
    cleanup()
    // A template and a finished run: both again, each one click.
    onGenerateInstructions.mockClear()
    const completed = { ...attempt, executionStatus: 'COMPLETED' as const }
    renderRail({ onGenerateInstructions, run: { start, available: true }, extraction: { ...defaultController, attempt: completed } })
    const done = within(screen.getByRole('navigation', { name: 'Template and results' }))
    // Generating again asks first, as the Template view's Regenerate does; Cancel generates nothing.
    fireEvent.click(done.getByRole('button', { name: 'Generate the template again from the document' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Regenerate from the document' })).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog', { name: 'Regenerate from the document' })).not.toBeInTheDocument()
    expect(onGenerateInstructions).not.toHaveBeenCalled()
    fireEvent.click(done.getByRole('button', { name: 'Generate the template again from the document' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Regenerate from the document' })).getByRole('button', { name: /^Regenerate template/ }))
    expect(onGenerateInstructions).toHaveBeenCalledOnce()
    expect(screen.queryByRole('dialog', { name: 'Regenerate from the document' })).not.toBeInTheDocument()
    fireEvent.click(done.getByRole('button', { name: 'Extract this document again' }))
    expect(start).toHaveBeenCalledOnce()
    cleanup()
    // A run at work offers no second one; a read-only inspection offers neither action.
    renderRail({ onGenerateInstructions, run: { start, available: true }, extraction: { ...defaultController, attempt: { ...attempt, executionStatus: 'RUNNING' } } })
    expect(screen.queryByRole('button', { name: /^Extract this document/ })).not.toBeInTheDocument()
    cleanup()
    renderRail({ onGenerateInstructions, run: { start, available: true }, inspection: { ...defaultInspection, readOnly: true } })
    expect(screen.queryByRole('button', { name: /^Generate the template/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Extract this document/ })).not.toBeInTheDocument()
  })
})

describe('RightRail developer UI visibility', () => {
  it('hides the Evidence view by default', () => {
    renderRail({ open: true })

    expect(screen.queryByRole('button', { name: 'Evidence' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Open template/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Open results/ })).toBeInTheDocument()
  })

  it('falls back to the chat when the hidden Evidence view was selected', () => {
    renderRail({ open: true, view: 'evidence' })

    expect(screen.getByRole('heading', { name: 'Project chat' })).toBeInTheDocument()
  })

  it('names the view in the collapsed strip', () => {
    renderRail({ open: false })
    // The strip's word, beside the hidden header that keeps its own.
    expect(screen.getByText('Project chat', { selector: 'span' })).toBeVisible()
    cleanup()
    renderRail({ open: false, view: 'results' })
    expect(screen.getByText('Project chat · Results')).toBeInTheDocument()
  })

  it('restores the Evidence view when VITE_SHOW_DEVELOPER_UI=true', () => {
    vi.stubEnv('VITE_SHOW_DEVELOPER_UI', 'true')
    const onViewChange = vi.fn()
    renderRail({ open: true, onViewChange })

    fireEvent.click(screen.getByRole('button', { name: 'Evidence' }))
    expect(onViewChange).toHaveBeenCalledExactlyOnceWith('evidence')
  })
})

describe('RightRail collapsed', () => {
  it('keeps every body mounted, hidden beside the strip, and the same nodes once expanded', () => {
    const view = renderRail({ view: 'results', extraction: { ...defaultController, attempt } })
    const body = screen.getByText('Durable results'), chat = chatInput()
    const slot = results().historySlot
    view.setOpen(false)
    expect(screen.getByText('Project chat · Results')).toBeVisible()
    expect(screen.queryByRole('heading')).not.toBeInTheDocument()
    expect(body).toBeInTheDocument()
    expect(body).not.toBeVisible()
    expect(chat).not.toBeVisible()
    expect(results().railOpen).toBe(false)
    expect(results().historySlot).toBe(slot)
    view.setOpen(true)
    // Nothing was mounted again: one-by-one, drafts, an input edit, an export and a chat request go on.
    expect(screen.getByText('Durable results')).toBe(body)
    expect(screen.getByText('Durable results')).toBeVisible()
    expect(chatInput()).toBe(chat)
    expect(screen.queryByText('Project chat · Results')).not.toBeInTheDocument()
    expect(results().railOpen).toBe(true)
    expect(results().historySlot).toBe(slot)
  })

  it('reads History\'s saved versions only while History shows', () => {
    const view = renderRail({ view: 'history', extraction: { ...defaultController, attempt } })
    expect(results().historyShown).toBe(true)
    view.setOpen(false)
    expect(results().historyShown).toBe(false)
    view.setOpen(true)
    expect(results().historyShown).toBe(true)
  })

  it('moves nothing on the document while collapsed', () => {
    const parsedDocument = decodeParsedDocument(rawDocument), anchor = parsedDocument.evidence_index.anchors[0]!
    const onSelectEvidence = vi.fn()
    const view = renderRail({ view: 'results', extraction: { ...defaultController, attempt }, inspection: { ...defaultInspection, parsedDocument }, onSelectEvidence })
    view.setOpen(false)
    results().onEvidence(anchor.anchor_id)
    expect(onSelectEvidence).not.toHaveBeenCalled()
    view.setOpen(true)
    results().onEvidence(anchor.anchor_id)
    expect(onSelectEvidence).toHaveBeenCalledExactlyOnceWith(anchor, undefined)
  })

  it('mounts the status banner only while open, so expanding announces its alert', () => {
    const reading = { error: 'Extraction status is unavailable.' }
    const latestReader = { subscribe: () => () => {}, snapshot: () => reading, refresh: vi.fn() } as unknown as DurableReader
    const view = renderRail({ extraction: { ...defaultController, attempt }, latestReader })
    view.setOpen(false)
    expect(screen.queryByText('Extraction status is unavailable.')).not.toBeInTheDocument()
    view.setOpen(true)
    expect(screen.getByRole('alert')).toHaveTextContent('Extraction status is unavailable.')
  })

  it('passes the focus to the other toggle on each collapse and expand, and moves none on mount', () => {
    const view = renderRail()
    expect(document.body).toHaveFocus()
    view.setOpen(false)
    expect(screen.getByTitle('Expand panel')).toHaveFocus()
    view.setOpen(true)
    expect(screen.getByTitle('Collapse panel')).toHaveFocus()
  })

  it('keeps the template chat\'s composer under every view, not only the chat', () => {
    renderRail({ view: 'results', extraction: { ...defaultController, attempt } })
    expect(document.getElementById('rail-panel-schema')).not.toBeVisible()
    expect(chatInput()).toBeVisible()
  })

  it('keeps a template chat request running through a collapse', async () => {
    const schema = testSchema()
    vi.spyOn(schema, 'requestModelEdit').mockResolvedValue({ projectContextId: 'project', extractionSchemaId: 'schema', schemaRevisionId: 'revision' })
    vi.mocked(requestSchemaEdit).mockReturnValue(new Promise(() => {}))
    const view = renderRail({ schema })
    const input = chatInput()
    fireEvent.change(input, { target: { value: 'Check fields' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(requestSchemaEdit).toHaveBeenCalledOnce())
    const signal = vi.mocked(requestSchemaEdit).mock.calls[0]![2]!
    view.setOpen(false)
    view.setOpen(true)
    expect(signal.aborted).toBe(false)
    view.unmount()
    expect(signal.aborted).toBe(true)
  })
})

describe('RightRail owns Regenerate', () => {
  it('blocks Regenerate from the template menu and workflow while a proposal is pending', () => {
    const schema = testSchema()
    const proposal = schema.markProposal()
    const onGenerateInstructions = vi.fn()
    const rail = renderRail({ schema, view: 'schema', onGenerateInstructions })
    fireEvent.click(screen.getByRole('button', { name: 'Template actions' }))
    expect(screen.getByRole('menuitem', { name: 'Regenerate from the document…' })).toBeDisabled()
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    rail.setView('chat')
    expect(screen.getByRole('button', { name: 'Generate the template again from the document' })).toBeDisabled()
    expect(onGenerateInstructions).not.toHaveBeenCalled()
    act(() => proposal.release())
    expect(screen.getByRole('button', { name: 'Generate the template again from the document' })).toBeEnabled()
  })

  it('shares one dialog and its instructions between the template menu and chat workflow', () => {
    const schema = testSchema()
    schema.commit(nodes => nodes.map(node => node.id === 'title' ? { ...node, description: 'Use the printed title.' } : node), '')
    const onGenerateInstructions = vi.fn()
    const rail = renderRail({ schema, view: 'schema', onGenerateInstructions })
    fireEvent.click(screen.getByRole('button', { name: 'Template actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Regenerate from the document…' }))
    const dialog = screen.getByRole('dialog', { name: 'Regenerate from the document' })
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    const input = within(dialog).getByPlaceholderText(/^Add a generation instruction/)
    fireEvent.change(input, { target: { value: 'Keep dates as printed.' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(onGenerateInstructions).not.toHaveBeenCalled()
    rail.setView('chat')
    fireEvent.click(screen.getByRole('button', { name: 'Generate the template again from the document' }))
    const reopened = screen.getByRole('dialog', { name: 'Regenerate from the document' })
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(within(reopened).getByText('Keep dates as printed.')).toBeVisible()
    fireEvent.click(within(reopened).getByRole('button', { name: /^Regenerate template/ }))
    expect(onGenerateInstructions).toHaveBeenCalledExactlyOnceWith('Keep dates as printed.\n\nField notes from the current template:\n- title: Use the printed title.')
    expect(screen.queryByRole('dialog', { name: 'Regenerate from the document' })).not.toBeInTheDocument()
  })

  it('closes a Regenerate dialog when the current draft is replaced', () => {
    const schema = testSchema()
    const onGenerateInstructions = vi.fn()
    renderRail({ schema, onGenerateInstructions })
    fireEvent.click(screen.getByRole('button', { name: 'Generate the template again from the document' }))
    expect(screen.getByRole('dialog', { name: 'Regenerate from the document' })).toBeVisible()
    act(() => schema.replaceDraft({ recordDescription: 'Replacement.', schemaNodes: [{ id: 'replacement', name: 'replacement', type: 'string' }] }, ''))
    expect(screen.queryByRole('dialog', { name: 'Regenerate from the document' })).not.toBeInTheDocument()
    expect(onGenerateInstructions).not.toHaveBeenCalled()
  })
})

describe('RightRail asked to extract in the chat', () => {
  const summary = { phase: 'pilot' as const, extractionCount: 0, extractedSourceDocumentCount: 0, reviewedSourceDocumentCount: 0,
    staleSourceDocumentCount: 0, pendingExtractionSourceDocumentCount: 3, currentSchemaRevisionId: 'revision',
    schemaStabilised: false, currentSchemaRevisionReviewed: false, lastActivityAt: '2026-11-01T00:00:00.000Z', runningBatch: null }
  const documents = [{ id: 'here', name: 'test.pdf' }, { id: 'b', name: 'b.pdf' }, { id: 'c', name: 'c.pdf' }]

  async function ask(text: string) {
    const input = chatInput()
    fireEvent.change(input, { target: { value: text } })
    fireEvent.keyDown(input, { key: 'Enter' })
    return screen.findByRole('region', { name: 'Extract' })
  }

  it('lets the researcher run this document alone, and offers the project\'s documents only once the template is saved', async () => {
    const schema = testSchema()
    // The model context names the revision the draft stands on, so the reply is not taken as stale.
    vi.spyOn(schema, 'requestModelEdit').mockResolvedValue({ projectContextId: 'project', extractionSchemaId: 'schema',
      schemaRevisionId: schema.snapshot().extractableSchemaRevisionId as string })
    vi.mocked(requestSchemaEdit).mockResolvedValue({ status: 'requested', action: 'extract' })
    const run = { start: vi.fn(), available: true }
    const project = { guide: { summary, documents, currentDocumentId: 'here', batches: [], latest: null, roundId: null, busy: false, error: null },
      start: vi.fn(), approve: vi.fn(), stopBatch: vi.fn(), open: vi.fn(), openProject: vi.fn() }
    renderRail({ schema, run, project })

    let step = await ask('Generate the results')
    expect(screen.getByText('Choose what to extract below.')).toBeInTheDocument()
    fireEvent.click(within(step).getByRole('button', { name: /^Only this document/ }))
    expect(run.start).toHaveBeenCalledOnce()
    expect(screen.queryByRole('region', { name: 'Extract' })).not.toBeInTheDocument()

    // This draft has no saved revision yet, so nothing of the project can run on it; Esc ends the request.
    step = await ask('Now extract the others too')
    expect(within(step).queryByRole('checkbox')).not.toBeInTheDocument()
    fireEvent.keyDown(step, { key: 'Escape' })
    expect(screen.queryByRole('region', { name: 'Extract' })).not.toBeInTheDocument()
    expect(project.start).not.toHaveBeenCalled()
  })

  it('leaves the template as it is for a message that changes nothing, and says how to extract', async () => {
    const schema = testSchema()
    // The model context names the revision the draft stands on, so the reply is not taken as stale.
    vi.spyOn(schema, 'requestModelEdit').mockResolvedValue({ projectContextId: 'project', extractionSchemaId: 'schema',
      schemaRevisionId: schema.snapshot().extractableSchemaRevisionId as string })
    vi.mocked(requestSchemaEdit).mockResolvedValue({ status: 'proposed', fields: {}, additions: [], issues: [] })
    renderRail({ schema })
    const input = chatInput()
    fireEvent.change(input, { target: { value: 'keep it' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(await screen.findByText(/That leaves the template as it is/)).toBeInTheDocument()
  })
})

describe('RightRail carries out what a chat message asks for', () => {
  function schemaFor() {
    const schema = testSchema()
    // The model context names the revision the draft stands on, so the reply is not taken as stale.
    vi.spyOn(schema, 'requestModelEdit').mockResolvedValue({ projectContextId: 'project', extractionSchemaId: 'schema',
      schemaRevisionId: schema.snapshot().extractableSchemaRevisionId as string })
    return schema
  }
  const say = (text: string) => {
    const input = chatInput()
    fireEvent.change(input, { target: { value: text } })
    fireEvent.keyDown(input, { key: 'Enter' })
  }

  it('goes ahead with the step\'s lead option for a yes, reading the step beside the message', async () => {
    vi.mocked(requestSchemaEdit).mockResolvedValue({ status: 'requested', action: 'confirm', focus: null })
    const run = { start: vi.fn(), available: true }
    renderRail({ schema: schemaFor(), run })
    expect(screen.getByRole('region', { name: 'Run extraction' })).toBeInTheDocument()
    say('yes, go ahead')
    await waitFor(() => expect(run.start).toHaveBeenCalledOnce())
    expect(vi.mocked(requestSchemaEdit).mock.calls[0]![5]).toBe('Run extraction: Run the extraction on test.pdf?')
    // The step answered is noted in the conversation, as a click on it is.
    expect(screen.getByTitle('Run extraction')).toBeInTheDocument()
  })

  it('does not send an extraction to models chosen while the assistant was interpreting yes', async () => {
    const reply = Promise.withResolvers<{ status: 'requested'; action: 'confirm'; focus: null }>()
    vi.mocked(requestSchemaEdit).mockReturnValueOnce(reply.promise)
    const run = { start: vi.fn(), available: true, modelBinding: 'fields-a' }
    const rail = renderRail({ schema: schemaFor(), run })
    say('yes')
    await waitFor(() => expect(requestSchemaEdit).toHaveBeenCalledOnce())
    rail.setRun({ ...run, modelBinding: 'fields-b' })
    await act(async () => reply.resolve({ status: 'requested', action: 'confirm', focus: null }))
    expect(await screen.findByText(/Check the template and models before choosing again/)).toBeVisible()
    expect(run.start).not.toHaveBeenCalled()
    vi.mocked(requestSchemaEdit).mockResolvedValueOnce({ status: 'requested', action: 'confirm', focus: null })
    say('yes')
    await waitFor(() => expect(run.start).toHaveBeenCalledOnce())
  })

  it('says so when a yes has nothing to go ahead with', async () => {
    vi.mocked(requestSchemaEdit).mockResolvedValue({ status: 'requested', action: 'confirm', focus: null })
    renderRail({ schema: schemaFor() })
    say('yes')
    expect(await screen.findByText(/There is nothing here to go ahead with/)).toBeInTheDocument()
  })

  it('asks before generating the template again, with what it should hold among its instructions', async () => {
    vi.mocked(requestSchemaEdit).mockResolvedValue({ status: 'requested', action: 'generate', focus: 'the dates' })
    const onGenerateInstructions = vi.fn()
    renderRail({ schema: schemaFor(), onGenerateInstructions })
    say('give me a template of this doc, focusing on the dates')
    const dialog = await screen.findByRole('dialog', { name: 'Regenerate from the document' })
    expect(within(dialog).getByText('the dates')).toBeInTheDocument()
    expect(onGenerateInstructions).not.toHaveBeenCalled()
  })
})

describe('Issue #491 RightRail auto-close preview and inline template blocker banners', () => {
  it('auto-closes historicalPreview and in-flight previewingRevisionId when leaving Template or collapsing the rail', async () => {
    const rev1 = {
      schemaRevisionId: 'rev-1',
      extractionSchemaId: 'schema-1',
      revisionNumber: 1,
      origin: 'suggestion' as const,
      createdAt: '2026-10-01T00:00:00.000Z',
      stabilisedAt: null,
      recordDescription: 'Historical.',
      recordScope: 'document' as const,
      schemaNodes: [{ id: 'title', name: 'title', type: 'string' as const }],
    }
    const pendingPreview = Promise.withResolvers<typeof rev1>()
    const schema = createSchemaEditorController(
      {
        ...testSchemaPersistence(),
        getRevision: vi.fn(() => pendingPreview.promise),
      },
      {
        initialDraft: { recordDescription: 'Current.', schemaNodes: [{ id: 'title', name: 'title', type: 'string' }] },
      },
    )

    const rail = renderRail({ schema, view: 'schema', open: true })
    // In-flight previewingRevisionId closes on leaving schema view
    act(() => {
      void schema.previewHistoricalRevision('rev-1')
    })
    expect(schema.snapshot().previewingRevisionId).toBe('rev-1')
    rail.setView('chat')
    await waitFor(() => expect(schema.snapshot().previewingRevisionId).toBeNull())

    // Loaded historicalPreview closes on rail collapse
    rail.setView('schema')
    pendingPreview.resolve(rev1)
    await act(async () => {
      await schema.previewHistoricalRevision('rev-1')
    })
    expect(schema.snapshot().historicalPreview).not.toBeNull()
    rail.setOpen(false)
    await waitFor(() => expect(schema.snapshot().historicalPreview).toBeNull())
  })

  it('shows inline conflict and open-edit banners when open outside Template view without duplicating Save or Cancel text', async () => {
    const rev1 = {
      schemaRevisionId: 'rev-1',
      extractionSchemaId: 'schema-1',
      revisionNumber: 1,
      origin: 'suggestion' as const,
      createdAt: '2026-10-01T00:00:00.000Z',
      stabilisedAt: null,
      recordDescription: 'One.',
      recordScope: 'document' as const,
      schemaNodes: [{ id: 'title', name: 'title', type: 'string' as const }],
    }
    const rev2 = { ...rev1, schemaRevisionId: 'rev-2', revisionNumber: 2 }
    const fetchCurrent = vi.fn(async () => ({ revision: rev2 }))
    let saveState: import('./schemaSaveCoordinator').SchemaSaveState = {
      status: 'conflict',
      acknowledged: rev1,
      draft: { recordDescription: 'One.', schemaNodes: rev1.schemaNodes },
      recordScope: 'document',
      currentRevision: rev2,
    }
    const listeners = new Set<() => void>()
    const conflictSchema = createSchemaEditorController(
      {
        ...testSchemaPersistence(),
        saveState: () => saveState,
        fetchCurrent,
        reloadCurrent: (fresh) => {
          const target = fresh ?? rev2
          saveState = {
            status: 'saved',
            acknowledged: target,
            draft: { recordDescription: target.recordDescription, schemaNodes: target.schemaNodes },
            recordScope: target.recordScope,
          }
          for (const listener of listeners) listener()
          return target
        },
        onChange: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      },
      { initialDraft: saveState.draft, initialRevisionNumber: 1 },
    )

    // Conflict banner in chat view: handles rejection first, then succeeds
    fetchCurrent.mockRejectedValueOnce(new Error('Network offline'))
    renderRail({ schema: conflictSchema, view: 'chat', open: true })
    expect(screen.getByText('The template changed in another tab or window.')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Reload latest template' }))
    expect(await screen.findByText('Network offline')).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: 'Reload latest template' }))
    await waitFor(() => expect(screen.queryByText('The template changed in another tab or window.')).not.toBeInTheDocument())

    // Open edit banner in chat view: does NOT render 'Save or Cancel the open edit first.' outside hidden SchemaPanel
    const onViewChange = vi.fn()
    cleanup()
    const editSchema = testSchema()
    editSchema.beginInput('description', 'Draft', (value) => ({ recordDescription: value, schemaNodes: rev1.schemaNodes }))
    renderRail({ schema: editSchema, view: 'chat', open: true, onViewChange })
    expect(screen.getByText('You have an unfinished template edit.')).toBeVisible()
    const schemaPanel = document.getElementById('rail-panel-schema')!
    expect(screen.getAllByText('Save or Cancel the open edit first.')).toHaveLength(1)
    expect(schemaPanel).toContainElement(screen.getByText('Save or Cancel the open edit first.'))
    fireEvent.click(screen.getByRole('button', { name: 'Open edit' }))
    expect(onViewChange).toHaveBeenCalledWith('schema')
  })

  it('portals Compare controls into the single RightRail header, offers contextual back, and preserves state on collapse', () => {
    const onViewChange = vi.fn()
    let view: RailView = 'results'
    const rendered = render(
      <RightRail
        open
        onToggle={vi.fn()}
        view={view}
        onViewChange={(next) => {
          onViewChange(next)
          view = next
        }}
        schema={testSchema()}
        onClearDraft={vi.fn()}
        extraction={{ ...defaultController, attempt }}
        inspection={{ ...defaultInspection, attempt }}
        currentSchemaRevision={{ schemaRevisionId: 'revision-1', revisionNumber: 1, recordScope: 'document' }}
        sourceDocumentName="test.pdf"
        sourceRepresentationId="source-representation"
        onSelectEvidence={vi.fn()}
        selection={createSelectionChannel()}
        projectContextId="proj-1"
        sourceDocumentId="document-1"
        extractionSchemaId="schema-1"
      />,
    )

    // Open Compare via Results mock prop so compareReturnView captures 'results'
    act(() => {
      results().onCompare!({ mode: 'runs', baselineExtractionId: 'ext-0', targetExtractionId: 'extraction-1' })
    })
    expect(onViewChange).toHaveBeenCalledWith('compare')
    rendered.rerender(
      <RightRail
        open
        onToggle={vi.fn()}
        view="compare"
        onViewChange={onViewChange}
        schema={testSchema()}
        onClearDraft={vi.fn()}
        extraction={{ ...defaultController, attempt }}
        inspection={{ ...defaultInspection, attempt }}
        currentSchemaRevision={{ schemaRevisionId: 'revision-1', revisionNumber: 1, recordScope: 'document' }}
        sourceDocumentName="test.pdf"
        sourceRepresentationId="source-representation"
        onSelectEvidence={vi.fn()}
        selection={createSelectionChannel()}
        projectContextId="proj-1"
        sourceDocumentId="document-1"
        extractionSchemaId="schema-1"
      />,
    )

    // Single header: back button shows contextual "Results", portal holds mode group + Expand, no duplicate <h3>
    expect(screen.getByRole('button', { name: 'Back to Results' })).toBeVisible()
    expect(screen.getByRole('group', { name: 'Compare mode' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Expand' })).toBeVisible()
    expect(screen.queryByRole('heading', { level: 3, name: 'Compare' })).not.toBeInTheDocument()

    // Collapse & re-expand keeps #rail-panel-compare mounted
    rendered.rerender(
      <RightRail
        open={false}
        onToggle={vi.fn()}
        view="compare"
        onViewChange={onViewChange}
        schema={testSchema()}
        onClearDraft={vi.fn()}
        extraction={{ ...defaultController, attempt }}
        inspection={{ ...defaultInspection, attempt }}
        currentSchemaRevision={{ schemaRevisionId: 'revision-1', revisionNumber: 1, recordScope: 'document' }}
        sourceDocumentName="test.pdf"
        sourceRepresentationId="source-representation"
        onSelectEvidence={vi.fn()}
        selection={createSelectionChannel()}
        projectContextId="proj-1"
        sourceDocumentId="document-1"
        extractionSchemaId="schema-1"
      />,
    )
    expect(document.getElementById('rail-panel-compare')).toBeInTheDocument()

    rendered.rerender(
      <RightRail
        open
        onToggle={vi.fn()}
        view="compare"
        onViewChange={onViewChange}
        schema={testSchema()}
        onClearDraft={vi.fn()}
        extraction={{ ...defaultController, attempt }}
        inspection={{ ...defaultInspection, attempt }}
        currentSchemaRevision={{ schemaRevisionId: 'revision-1', revisionNumber: 1, recordScope: 'document' }}
        sourceDocumentName="test.pdf"
        sourceRepresentationId="source-representation"
        onSelectEvidence={vi.fn()}
        selection={createSelectionChannel()}
        projectContextId="proj-1"
        sourceDocumentId="document-1"
        extractionSchemaId="schema-1"
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Back to Results' }))
    expect(onViewChange).toHaveBeenCalledWith('results')
  })

  it('defaults Compare contextual back button to Chat when mounted directly with no extraction', () => {
    const onViewChange = vi.fn()
    renderRail({ view: 'compare', onViewChange })
    expect(screen.getByRole('button', { name: 'Back to chat' })).toBeVisible()
  })

  it('preserves History as the contextual back target when entering Compare externally from History', () => {
    const onViewChange = vi.fn()
    const { setView } = renderRail({
      view: 'history',
      onViewChange,
      extraction: { ...defaultController, attempt },
      inspection: { ...defaultInspection, attempt },
      documentHistory: () => <div>Document history content</div>,
    })

    setView('compare')

    const back = screen.getByRole('button', { name: 'Back to History' })
    expect(back).toBeVisible()
    fireEvent.click(back)
    expect(onViewChange).toHaveBeenCalledWith('history')
  })

  it.each([
    'click', 'yes', 'yes during history read', 'yes after history read', 'yes during second history read',
  ])('checks the paused extraction and a new template before replacing it via %s', async mode => {
    const command = vi.fn()
    const start = vi.fn()
    const restart = vi.fn()
    const earlierAttempt: ExtractionAttempt = { ...attempt, schemaRevisionId: 'earlier-revision' }
    const reading = { state: {
      extractionId: earlierAttempt.extractionId, status: 'PAUSED', controlVersion: 5,
      selection: { id: 'adopted', schemaRevisionId: earlierAttempt.schemaRevisionId },
    } }
    const reader = { subscribe: () => () => {}, snapshot: () => reading } as unknown as DurableReader
    const rev2 = {
      schemaRevisionId: 'revision-2',
      extractionSchemaId: 'schema-1',
      revisionNumber: 2,
      origin: 'researcher-edit' as const,
      createdAt: '2026-10-05T00:00:00.000Z',
      recordDescription: 'One record.',
      recordScope: 'document' as const,
      schemaNodes: [{ id: 'title', name: 'title', type: 'string' as const }],
      stabilisedAt: null,
    }
    const schema = createSchemaEditorController(
      durableSchemaPersistence({
        projectContextId: 'project-1',
        initial: rev2,
        debounceMs: 0,
        append: async () => rev2,
        initialize: async () => rev2,
        listRevisions: async () => [],
        getRevision: async () => rev2,
      }),
      {
        initialDraft: { recordDescription: rev2.recordDescription, schemaNodes: rev2.schemaNodes },
        initialRevisionNumber: 2,
        initialExtractableRevisionId: rev2.schemaRevisionId,
      },
    )
    vi.spyOn(schema, 'requestModelEdit').mockResolvedValue({
      projectContextId: 'project-1', extractionSchemaId: 'schema-1', schemaRevisionId: rev2.schemaRevisionId,
    })
    const answer = Promise.withResolvers<{ status: 'requested'; action: 'confirm'; focus: null }>()
    vi.mocked(requestSchemaEdit).mockImplementationOnce(() => answer.promise)
    renderRail({
      view: 'chat',
      schema,
      extraction: { ...defaultController, attempt: earlierAttempt, canRun: false },
      inspection: { ...defaultInspection, attempt: earlierAttempt, reader },
      run: { start, restart, available: false, restartUnavailableReason: null },
      runUnavailableReason: 'The latest Extraction can still continue: pause, resume or stop it in the chat.',
      control: { command, busy: false },
    })
    const restartBtn = within(screen.getByRole('region', { name: 'Extraction' }))
      .getByRole('button', { name: /Run again with the current template/ })
    expect(restartBtn).not.toBeDisabled()
    if (mode === 'click') fireEvent.click(restartBtn)
    else {
      const box = chatInput()
      fireEvent.change(box, { target: { value: 'yes' } })
      fireEvent.keyDown(box, { key: 'Enter' })
      await waitFor(() => expect(requestSchemaEdit).toHaveBeenCalledOnce())
      const page = Promise.withResolvers<void>()
      if (mode.includes('history')) {
        const earlier = Promise.withResolvers<void>()
        if (mode === 'yes during second history read') act(() => results().onShowResults!(earlier.promise))
        act(() => results().onShowResults!(page.promise))
        if (mode === 'yes during second history read') await act(async () => earlier.resolve())
        expect(screen.getByRole('textbox', { name: 'Opening saved results…' })).toBeDisabled()
        if (mode === 'yes after history read') await act(async () => page.resolve())
      }
      await act(async () => answer.resolve({ status: 'requested', action: 'confirm', focus: null }))
      if (mode.includes('during')) await act(async () => page.resolve())
      expect(chatInput()).toBeEnabled()
    }
    if (mode.includes('history')) expect(restart).not.toHaveBeenCalled()
    else expect(restart).toHaveBeenCalledExactlyOnceWith({ selectionId: 'adopted', controlVersion: 5 })
    expect(command).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })

  it('pins Web correction target to the displayed live snapshotVersion and rejects corrections if live snapshot advances during classification (Round 5 MEDIUM #9)', async () => {
    const listeners = new Set<() => void>()
    let snapshotVersion = 1
    let currentReading = {
      state: {
        extractionId: 'extraction-1',
        status: 'RUNNING' as const,
        snapshotVersion: 1,
        feedbackVersion: 0,
        assessmentVersion: 0,
        totalRecords: 1,
        completedUnits: 1,
        totalUnits: 2,
        pendingInputs: 0,
        latestFinalization: null,
      },
      latestPage: {
        extractionId: 'extraction-1',
        snapshotVersion: 1,
        feedbackVersion: 0,
        assessmentVersion: 0,
        values: [],
        total: 1,
        page: 1,
        pageSize: 50,
        finalization: null,
        review: null,
      },
      pageError: null,
      connection: 'connected' as const,
      error: null,
    }
    const reader = {
      snapshot: () => currentReading,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      refresh: vi.fn(async () => currentReading),
    } as unknown as DurableReader

    const editDeferred = Promise.withResolvers<Awaited<ReturnType<typeof requestSchemaEdit>>>()
    vi.mocked(requestSchemaEdit).mockReturnValueOnce(editDeferred.promise)

    const schema = testSchema()
    vi.spyOn(schema, 'requestModelEdit').mockResolvedValue({
      projectContextId: 'project',
      extractionSchemaId: 'schema',
      schemaRevisionId: schema.snapshot().extractableSchemaRevisionId as string,
    })

    renderRail({
      view: 'chat',
      schema,
      extraction: { ...defaultController, attempt },
      inspection: { ...defaultInspection, attempt, reader },
      latestReader: reader,
    })

    // Send a correction request while live snapshot 1 is displayed.
    const box = chatInput()
    fireEvent.change(box, { target: { value: 'Fix record 1 title to 1854' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(requestSchemaEdit).toHaveBeenCalledOnce())

    // Live extraction advances from snapshot 1 -> snapshot 2 while classification is in flight.
    act(() => {
      snapshotVersion = 2
      currentReading = {
        ...currentReading,
        state: { ...currentReading.state, snapshotVersion },
        latestPage: { ...currentReading.latestPage, snapshotVersion },
      }
      for (const listener of listeners) listener()
    })

    // Classification resolves with action: 'correct' -> MUST refuse to propose against snapshot 2.
    await act(async () => {
      editDeferred.resolve({ status: 'requested', action: 'correct' })
    })
    await waitFor(() => expect(screen.getByText(/results changed while the request was running/i)).toBeVisible())
    expect(requestResultCorrections).not.toHaveBeenCalled()
  })

  it('tracks DurableResults local History cuts via onDisplayedCut so Web corrections target snapshot N and disable on read-only decision cuts (Round 6 HIGH #2)', async () => {
    const readingSnapshot = {
      state: {
        extractionId: 'extraction-1',
        status: 'COMPLETED' as const,
        snapshotVersion: 2,
        feedbackVersion: 1,
        assessmentVersion: 0,
        totalRecords: 1,
        completedUnits: 1,
        totalUnits: 1,
        pendingInputs: 0,
        latestFinalization: null,
      },
      latestPage: {
        extractionId: 'extraction-1',
        snapshotVersion: 2,
        feedbackVersion: 1,
        assessmentVersion: 0,
        values: [],
        total: 1,
        page: 1,
        pageSize: 50,
        finalization: null,
        review: null,
      },
      pageError: null,
      connection: 'connected' as const,
      error: null,
    }
    const reader = {
      snapshot: () => readingSnapshot,
      subscribe: () => () => {},
      refresh: vi.fn(async () => readingSnapshot),
    } as unknown as DurableReader

    vi.mocked(requestSchemaEdit).mockResolvedValue({ status: 'requested', action: 'correct' })
    vi.mocked(requestResultCorrections).mockResolvedValue({
      extractionId: 'extraction-1',
      snapshotVersion: 1,
      reply: 'Updated snapshot 1.',
      dropped: [],
      corrections: [],
    })

    const schema = testSchema()
    vi.spyOn(schema, 'requestModelEdit').mockResolvedValue({
      projectContextId: 'project',
      extractionSchemaId: 'schema',
      schemaRevisionId: schema.snapshot().extractableSchemaRevisionId as string,
    })

    renderRail({
      view: 'results',
      schema,
      extraction: { ...defaultController, attempt },
      inspection: { ...defaultInspection, attempt, reader },
      latestReader: reader,
    })

    // DurableResults opens earlier snapshot 1 locally via History while live reader remains at snapshot 2.
    const onDisplayedCut = results().onDisplayedCut
    expect(typeof onDisplayedCut).toBe('function')
    act(() => {
      onDisplayedCut?.({ extractionId: 'extraction-1', snapshotVersion: 1, feedbackVersion: 0, readOnly: false })
    })

    // Request a correction -> MUST target snapshotVersion 1 (NOT live snapshot 2).
    const box = chatInput()
    fireEvent.change(box, { target: { value: 'Fix record 1 title' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(requestResultCorrections).toHaveBeenCalledOnce())
    expect(vi.mocked(requestResultCorrections).mock.calls[0]![0]).toEqual({
      extractionId: 'extraction-1',
      snapshotVersion: 1,
    })

    // Opening a finalized decision cut sets readOnly: true -> hides any proposed overlay and disables corrections.
    const change = { valueId: 'value-1', label: 'Record 1 › title', action: 'EDITED' as const, current: 'A', value: 'B', expectedRevision: 0, reason: null }
    proposal.pending = { request: 2, proposal: { extractionId: 'extraction-1', snapshotVersion: 2, corrections: [change], reply: null, dropped: [] } }
    act(() => {
      onDisplayedCut?.({ extractionId: 'extraction-1', snapshotVersion: 1, feedbackVersion: 1, readOnly: true })
    })
    expect(results().proposed).toBeNull()
  })

  it('disables chat corrections while a linked review cut is still loading or failed to load (Round 7 MEDIUM #4)', async () => {
    const readingSnapshot = {
      state: {
        extractionId: 'extraction-1',
        status: 'COMPLETED' as const,
        snapshotVersion: 2,
        feedbackVersion: 1,
        assessmentVersion: 0,
        totalRecords: 1,
        completedUnits: 1,
        totalUnits: 1,
        pendingInputs: 0,
        latestFinalization: null,
      },
      latestPage: {
        extractionId: 'extraction-1',
        snapshotVersion: 2,
        feedbackVersion: 1,
        assessmentVersion: 0,
        values: [],
        total: 1,
        page: 1,
        pageSize: 50,
        finalization: null,
        review: null,
      },
      pageError: null,
      connection: 'connected' as const,
      error: null,
    }
    const reader = {
      snapshot: () => readingSnapshot,
      subscribe: () => () => {},
      refresh: vi.fn(async () => readingSnapshot),
    } as unknown as DurableReader

    vi.mocked(requestSchemaEdit).mockResolvedValue({ status: 'requested', action: 'correct' })
    const schema = testSchema()
    vi.spyOn(schema, 'requestModelEdit').mockResolvedValue({
      projectContextId: 'project',
      extractionSchemaId: 'schema',
      schemaRevisionId: schema.snapshot().extractableSchemaRevisionId as string,
    })

    // Linked finalized review cut on the latest extraction: inspection.readOnly is false,
    // inspection.cut is non-null, and DurableResults has NOT reported onDisplayedCut yet (loading/failed).
    renderRail({
      view: 'results',
      schema,
      extraction: { ...defaultController, attempt },
      inspection: {
        ...defaultInspection,
        attempt,
        cut: { snapshotVersion: 1, feedbackVersion: 1 },
        readOnly: false,
        reader,
      },
      latestReader: reader,
    })

    const box = screen.getByRole('textbox') as HTMLTextAreaElement
    expect(box).toBeDisabled()
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(requestSchemaEdit).not.toHaveBeenCalled()
    expect(requestResultCorrections).not.toHaveBeenCalled()
  })

  it('blocks in-flight chat-confirmed pilot extraction when DurableResults opens a read-only decision cut (Round 12 #11)', async () => {
    const readingSnapshot = {
      state: {
        extractionId: 'extraction-1',
        status: 'COMPLETED' as const,
        snapshotVersion: 2,
        totalSpans: 1,
        completedSpans: 1,
        failedSpans: 0,
        finalizedReview: null,
      },
      latestPage: {
        extractionId: 'extraction-1',
        snapshotVersion: 2,
        feedbackVersion: 1,
        reviewCount: 0,
        values: [],
      },
      loading: false,
      error: null,
      terminal: true,
    }
    const reader = {
      subscribe: () => () => {},
      snapshot: () => readingSnapshot,
      refresh: vi.fn(async () => {}),
    } as unknown as ExtractionInspection['reader']

    const schema = testSchema()
    vi.spyOn(schema, 'requestModelEdit').mockResolvedValue({
      projectContextId: 'project',
      extractionSchemaId: 'schema',
      schemaRevisionId: schema.snapshot().extractableSchemaRevisionId as string,
    })
    const editGate = Promise.withResolvers<{ status: 'requested'; action: 'confirm'; focus: null }>()
    vi.mocked(requestSchemaEdit).mockImplementationOnce(() => editGate.promise)
    const startProject = vi.fn()
    const completed = { ...attempt, executionStatus: 'COMPLETED' as const }

    renderRail({
      view: 'results',
      schema,
      extraction: { ...defaultController, attempt: completed },
      inspection: {
        ...defaultInspection,
        attempt: completed,
        cut: null,
        readOnly: false,
        reader,
      },
      latestReader: reader,
      project: {
        guide: {
          summary: {
            extractedSourceDocumentCount: 1,
            reviewedSourceDocumentCount: 1,
            staleSourceDocumentCount: 0,
            extractionCount: 1,
            pendingExtractionSourceDocumentCount: 1,
            currentSchemaRevisionId: 'revision-1',
            schemaStabilised: false,
            currentSchemaRevisionReviewed: true,
            runningBatch: null,
            phase: 'pilot',
            lastActivityAt: '',
          },
          documents: [{ id: 'document-1', name: 'a.pdf' }, { id: 'document-2', name: 'b.pdf' }],
          currentDocumentId: 'document-1',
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
      },
    })

    // Say "yes" beside the live pilot offer before switching to a historical decision cut.
    const box = chatInput()
    fireEvent.change(box, { target: { value: 'yes' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(requestSchemaEdit).toHaveBeenCalledOnce())

    // Open a read-only historical decision cut in DurableResults while classification is pending.
    act(() => {
      results().onDisplayedCut?.({ extractionId: 'extraction-1', snapshotVersion: 1, feedbackVersion: 1, readOnly: true })
    })

    // Classification resolves as 'confirm' -> MUST NOT start pilot extraction while read-only cut is shown!
    await act(async () => {
      editGate.resolve({ status: 'requested', action: 'confirm', focus: null })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(startProject).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox')).toBeDisabled()
  })

  it('hides WorkflowCard rerun and regenerate actions in Chat when a historical decision cut is open in Results (Round 13 #7)', () => {
    const readingSnapshot = {
      state: {
        extractionId: 'extraction-1',
        status: 'COMPLETED' as const,
        snapshotVersion: 2,
        totalSpans: 1,
        completedSpans: 1,
        failedSpans: 0,
        finalizedReview: null,
      },
      latestPage: {
        extractionId: 'extraction-1',
        snapshotVersion: 2,
        feedbackVersion: 1,
        reviewCount: 0,
        values: [],
      },
      loading: false,
      error: null,
      terminal: true,
    }
    const reader = {
      subscribe: () => () => {},
      snapshot: () => readingSnapshot,
      refresh: vi.fn(async () => {}),
    } as unknown as ExtractionInspection['reader']

    const completed = { ...attempt, executionStatus: 'COMPLETED' as const }
    const view = renderRail({
      view: 'results',
      onGenerateInstructions: vi.fn(),
      run: { start: vi.fn(), available: true },
      extraction: { ...defaultController, attempt: completed },
      inspection: { ...defaultInspection, attempt: completed, cut: null, readOnly: false, reader },
      latestReader: reader,
    })

    // Open a finalized historical decision cut in Results, then switch back to Chat.
    act(() => {
      results().onDisplayedCut?.({ extractionId: 'extraction-1', snapshotVersion: 1, feedbackVersion: 1, readOnly: true })
    })
    fireEvent.click(screen.getByRole('button', { name: 'Back to chat' }))

    // WorkflowCard MUST NOT expose rerun or regenerate while the read-only decision cut is active.
    expect(screen.queryByRole('button', { name: 'Extract this document again' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Generate the template again from the document' })).not.toBeInTheDocument()
    view.unmount()
  })

  it('remounts DurableResults onto the live cut when Compare requests Review current value for the already-displayed extraction (R23-4)', async () => {
    let mounts = 0
    vi.mocked(DurableResults).mockImplementation(() => {
      useEffect(() => {
        mounts += 1
      }, [])
      return <p>Durable results</p>
    })
    const completed = { ...attempt, executionStatus: 'COMPLETED' as const }
    const rev1 = {
      schemaRevisionId: 'revision-1',
      extractionSchemaId: 'schema-1',
      revisionNumber: 1,
      origin: 'researcher-edit' as const,
      createdAt: '2026-10-05T00:00:00.000Z',
      stabilisedAt: null,
      recordDescription: 'One record.',
      recordScope: 'document' as const,
      schemaNodes: [{ id: 'title', name: 'title', type: 'string' as const }],
    }
    const pageFor = (extractionId: string, snapshotVersion: number, feedbackVersion: number, val: string) => ({
      extractionId,
      snapshotVersion,
      feedbackVersion,
      finalization: null,
      review: null,
      status: 'COMPLETED',
      reviewCounts: { required: 1, toCheck: 1, approved: 0, edited: 0, rejected: 0 },
      values: [
        {
          id: `v-${extractionId}`,
          recordId: 'rec-0',
          fieldId: 'title',
          path: ['document', 'title'],
          selectionId: 'sel-1',
          schemaRevisionId: 'revision-1',
          node: rev1.schemaNodes[0],
          modelValue: val,
          evidence: [],
          links: [],
          grounding: 'grounded',
          processing: 'saved',
          lineage: [],
          correction: null,
          historicalCorrection: null,
          correctionCompatibility: 'compatible',
        },
      ],
      total: 1,
      next: null,
      coverage: null,
      schemaRevisionId: 'revision-1',
      schemaRevisions: [],
    })
    const docHistSpy = vi.spyOn(durableApi, 'readDocumentHistory').mockResolvedValue({
      truncated: false,
      extractions: [
        {
          extractionId: 'extraction-1',
          createdAt: '2026-10-05T00:00:00.000Z',
          status: 'COMPLETED',
          strategy: 'ARTICLE',
          sourceRevisionNumber: 1,
          currentSource: true,
          batchExtractionId: null,
          schemaRevisions: [{ schemaRevisionId: 'revision-1', revisionNumber: 1 }],
          pendingSchemaRevision: null,
          finalizations: [{ snapshotVersion: 1, feedbackVersion: 1, finalizedAt: '2026-10-05T00:01:00.000Z' }],
        },
        {
          extractionId: 'extraction-0',
          createdAt: '2026-10-04T00:00:00.000Z',
          status: 'COMPLETED',
          strategy: 'ARTICLE',
          sourceRevisionNumber: 1,
          currentSource: true,
          batchExtractionId: null,
          schemaRevisions: [{ schemaRevisionId: 'revision-1', revisionNumber: 1 }],
          pendingSchemaRevision: null,
          finalizations: [],
        },
      ],
    } as never)
    const revHistSpy = vi.spyOn(durableApi, 'readDurableHistorySummary').mockResolvedValue({
      selections: [],
      finalizations: [{ snapshotVersion: 1, feedbackVersion: 1, finalizedAt: '2026-10-05T00:01:00.000Z', label: 'Review 1' }],
      snapshots: [
        { id: 's1', version: 1, valueCount: 1 },
        { id: 's2', version: 2, valueCount: 1 },
      ],
    } as never)
    const readValuesSpy = vi.spyOn(durableApi, 'readValues').mockImplementation(async (id, query) =>
      id === 'extraction-0'
        ? (pageFor('extraction-0', 1, 0, 'Earlier') as never)
        : (pageFor('extraction-1', Number(query?.snapshotVersion ?? 2), Number(query?.feedbackVersion ?? 2), 'Later') as never),
    )
    const listRevsSpy = vi.spyOn(schemaRevisionsApi, 'listSchemaRevisions').mockResolvedValue([
      { schemaRevisionId: 'revision-1', revisionNumber: 1, origin: 'researcher-edit', createdAt: '2026-10-05T00:00:00.000Z', stabilisedAt: null, fieldCount: 1 },
    ] as never)
    const getRevSpy = vi.spyOn(schemaRevisionsApi, 'getSchemaRevision').mockResolvedValue(rev1 as never)
    try {
      const onOpenExtraction = vi.fn()
      let currentView: RailView = 'results'
      const onViewChange = vi.fn((next: RailView) => {
        currentView = next
      })
      const renderCurrent = () => (
        <RightRail
          open
          onToggle={vi.fn()}
          view={currentView}
          onViewChange={onViewChange}
          schema={testSchema()}
          onClearDraft={vi.fn()}
          extraction={{ ...defaultController, attempt: completed }}
          inspection={{ ...defaultInspection, attempt: completed, cut: null, readOnly: false }}
          currentSchemaRevision={{ schemaRevisionId: 'revision-1', revisionNumber: 1, recordScope: 'document' }}
          sourceDocumentName="test.pdf"
          sourceRepresentationId="source-representation"
          onSelectEvidence={vi.fn()}
          selection={createSelectionChannel()}
          projectContextId="proj-1"
          sourceDocumentId="document-1"
          extractionSchemaId="schema-1"
          onOpenExtraction={onOpenExtraction}
        />
      )
      const rendered = render(renderCurrent())
      expect(mounts).toBe(1)

      // 1. History opens a finalized historical cut locally inside DurableResults (inspection.cut stays null).
      act(() => {
        results().onDisplayedCut?.({ extractionId: 'extraction-1', snapshotVersion: 1, feedbackVersion: 1, readOnly: true })
      })

      // 2. Open Compare targeting that local historical cut of extraction-1 vs extraction-0.
      act(() => {
        results().onCompare!({
          mode: 'runs',
          baselineExtractionId: 'extraction-0',
          targetExtractionId: 'extraction-1',
          targetCut: { snapshotVersion: 1, feedbackVersion: 1 },
        })
      })
      rendered.rerender(renderCurrent())

      // 3. Click "Review current value" in Compare -> calls onOpenTarget('extraction-1') without a cut.
      const reviewCurrentBtn = await screen.findByRole('button', { name: 'Review current value' })
      fireEvent.click(reviewCurrentBtn)
      rendered.rerender(renderCurrent())

      expect(onOpenExtraction).toHaveBeenCalledWith('extraction-1', undefined)
      // DurableResults MUST remount with a fresh key so it resets to the live cut instead of staying on 1:1.
      expect(mounts).toBe(2)

      // R26-1: Also remount when Results holds an editable intermediate snapshot (`readOnly: false, historical: false`)
      // opened from History while snapshot 2 is latest, and Compare requests Review current value.
      act(() => {
        results().onDisplayedCut?.({
          extractionId: 'extraction-1',
          snapshotVersion: 1,
          feedbackVersion: 1,
          readOnly: false,
          historical: false,
          pinnedCut: true,
        })
      })
      act(() => {
        results().onCompare!({
          mode: 'runs',
          baselineExtractionId: 'extraction-0',
          targetExtractionId: 'extraction-1',
          targetCut: { snapshotVersion: 1, feedbackVersion: 1 },
        })
      })
      rendered.rerender(renderCurrent())
      const reviewCurrentEditableBtn = await screen.findByRole('button', { name: 'Review current value' })
      fireEvent.click(reviewCurrentEditableBtn)
      rendered.rerender(renderCurrent())
      expect(mounts).toBe(3)

      // R24-7: Leaving Compare via external navigation (e.g. Browser Back switching view back to 'results')
      // must dismiss the mounted Compare session so reopening the same comparison re-emits its URL route.
      const onCompareRouteChange = vi.fn()
      let navView: RailView = 'results'
      const renderNav = () => (
        <RightRail
          open
          onToggle={vi.fn()}
          view={navView}
          onViewChange={(next) => {
            navView = next
          }}
          schema={testSchema()}
          onClearDraft={vi.fn()}
          extraction={{ ...defaultController, attempt: completed }}
          inspection={{ ...defaultInspection, attempt: completed, cut: null, readOnly: false }}
          currentSchemaRevision={{ schemaRevisionId: 'revision-1', revisionNumber: 1, recordScope: 'document' }}
          sourceDocumentName="test.pdf"
          sourceRepresentationId="source-representation"
          onSelectEvidence={vi.fn()}
          selection={createSelectionChannel()}
          projectContextId="proj-1"
          sourceDocumentId="document-1"
          extractionSchemaId="schema-1"
          onCompareRouteChange={onCompareRouteChange}
        />
      )
      rendered.unmount()
      const navRendered = render(renderNav())
      const sameReq = { mode: 'runs' as const, baselineExtractionId: 'extraction-0', targetExtractionId: 'extraction-1' }
      act(() => {
        results().onCompare!(sameReq)
      })
      navRendered.rerender(renderNav())
      await waitFor(() =>
        expect(onCompareRouteChange).toHaveBeenCalledWith(
          expect.objectContaining({ mode: 'runs', baselineExtractionId: 'extraction-0', targetExtractionId: 'extraction-1' }),
        ),
      )
      onCompareRouteChange.mockClear()

      // Simulate Browser Back: parent changes view back to 'results' without calling closeCompare().
      navView = 'results'
      navRendered.rerender(renderNav())
      expect(document.getElementById('rail-panel-compare')).not.toBeInTheDocument()

      // Reopen the exact same comparison from Results -> MUST emit the Compare route again!
      act(() => {
        results().onCompare!(sameReq)
      })
      navRendered.rerender(renderNav())
      await waitFor(() =>
        expect(onCompareRouteChange).toHaveBeenCalledWith(
          expect.objectContaining({ mode: 'runs', baselineExtractionId: 'extraction-0', targetExtractionId: 'extraction-1' }),
        ),
      )
      navRendered.unmount()

      // R29-8: Clicking "Review current value" from a pinned Compare route must emit ONE atomic
      // navigation (not `onCompareRouteChange(null)` followed by `onOpenExtraction`) so a single
      // Browser Back returns directly to Compare without an intermediate pinned Results entry.
      type NavEntry = { extractionId: string; reviewCut?: { snapshotVersion: number; feedbackVersion: number }; compare?: unknown }
      const historyStack: NavEntry[] = [
        {
          extractionId: 'extraction-1',
          reviewCut: { snapshotVersion: 1, feedbackVersion: 0 },
          compare: { mode: 'runs', baselineExtractionId: 'extraction-0', targetExtractionId: 'extraction-1' },
        },
      ]
      let atomicView: RailView = 'compare'
      const renderAtomic = () => (
        <RightRail
          open
          onToggle={vi.fn()}
          view={atomicView}
          onViewChange={(next) => {
            atomicView = next
          }}
          schema={testSchema()}
          onClearDraft={vi.fn()}
          extraction={{ ...defaultController, attempt: completed }}
          inspection={{ ...defaultInspection, attempt: completed, cut: { snapshotVersion: 1, feedbackVersion: 0 }, readOnly: false }}
          currentSchemaRevision={{ schemaRevisionId: 'revision-1', revisionNumber: 1, recordScope: 'document' }}
          sourceDocumentName="test.pdf"
          sourceRepresentationId="source-representation"
          onSelectEvidence={vi.fn()}
          selection={createSelectionChannel()}
          projectContextId="proj-1"
          sourceDocumentId="document-1"
          extractionSchemaId="schema-1"
          compareRequest={{
            mode: 'runs',
            baselineExtractionId: 'extraction-0',
            baselineCut: { snapshotVersion: 1, feedbackVersion: 0 },
            targetExtractionId: 'extraction-1',
            targetCut: { snapshotVersion: 1, feedbackVersion: 0 },
          }}
          onCompareRouteChange={(next) => {
            const top = historyStack[historyStack.length - 1]!
            historyStack.push({
              extractionId: top.extractionId,
              ...(top.reviewCut ? { reviewCut: top.reviewCut } : {}),
              ...(next ? { compare: next } : {}),
            })
          }}
          onOpenExtraction={(extractionId, cut) => {
            historyStack.push({
              extractionId,
              ...(cut ? { reviewCut: cut } : {}),
            })
          }}
        />
      )
      const atomicRendered = render(renderAtomic())
      const reviewCurrentAtomic = await screen.findByRole('button', { name: 'Review current value' })
      const stackBefore = historyStack.length
      fireEvent.click(reviewCurrentAtomic)
      expect(historyStack.length).toBe(stackBefore + 1)
      expect(historyStack[historyStack.length - 1]).toEqual({ extractionId: 'extraction-1' })
      // One Browser Back restores the exact Compare entry (no intermediate pinned Results entry).
      historyStack.pop()
      expect(historyStack[historyStack.length - 1]!.compare).toBeTruthy()
      atomicRendered.unmount()

      // R31-5: Opening the live run from Studio History while Results is displaying an editable
      // intermediate snapshot of the same extraction must remount DurableResults onto the live cut
      // and switch back to Results.
      let historyResultsMounts = 0
      vi.mocked(DurableResults).mockImplementation(() => {
        useEffect(() => {
          historyResultsMounts += 1
        }, [])
        return <p>Durable results</p>
      })
      const liveReaderSnap = {
        latestPage: {
          extractionId: completed.extractionId,
          snapshotVersion: 5,
          feedbackVersion: 0,
          total: 1,
          values: [],
          reviewCounts: { toCheck: 0, reviewed: 1 },
        },
        state: null,
        error: null,
      }
      const liveReader = {
        extractionId: completed.extractionId,
        subscribe: () => () => {},
        snapshot: () => liveReaderSnap,
        refresh: vi.fn(async () => {}),
      } as unknown as DurableReader
      const onHistoryOpenExtraction = vi.fn()
      const onHistoryViewChange = vi.fn()
      let capturedShownCut: { snapshotVersion: number; feedbackVersion: number } | null = null
      let triggerHistoryLiveOpen: ((extractionId: string, cut?: { snapshotVersion: number; feedbackVersion: number }) => void) | null = null
      renderRail({
        view: 'history',
        extraction: { ...defaultController, attempt: completed },
        inspection: { ...defaultInspection, attempt: completed, cut: null, readOnly: false, reader: liveReader },
        latestReader: liveReader,
        onOpenExtraction: onHistoryOpenExtraction,
        onViewChange: onHistoryViewChange,
        documentHistory: (_visible, shownCut, openExtractionFromHistory) => {
          capturedShownCut = shownCut
          triggerHistoryLiveOpen = openExtractionFromHistory
          return (
            <button type="button" onClick={() => openExtractionFromHistory(completed.extractionId)}>
              Open live from history
            </button>
          )
        },
      })
      const mountsBeforeHistoryLiveOpen = historyResultsMounts
      act(() => {
        results().onDisplayedCut?.({
          extractionId: completed.extractionId,
          snapshotVersion: 2,
          feedbackVersion: 0,
          readOnly: false,
          historical: false,
          pinnedCut: true,
        })
      })
      expect(capturedShownCut).toEqual({ snapshotVersion: 2, feedbackVersion: 0 })
      expect(triggerHistoryLiveOpen).toBeTypeOf('function')
      fireEvent.click(screen.getByRole('button', { name: 'Open live from history' }))
      expect(historyResultsMounts).toBe(mountsBeforeHistoryLiveOpen + 1)
      expect(onHistoryOpenExtraction).toHaveBeenCalledExactlyOnceWith(completed.extractionId, undefined)
      expect(onHistoryViewChange).toHaveBeenCalledWith('results')
      expect(capturedShownCut).toBeNull()
    } finally {
      docHistSpy.mockRestore()
      revHistSpy.mockRestore()
      readValuesSpy.mockRestore()
      listRevsSpy.mockRestore()
      getRevSpy.mockRestore()
      vi.mocked(DurableResults).mockImplementation(() => <p>Durable results</p>)
    }
  })
})
