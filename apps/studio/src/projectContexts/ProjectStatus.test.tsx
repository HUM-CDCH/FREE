// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ProjectStatus, { type ProjectBatchActions } from './ProjectStatus'
import type { ProjectContext } from './transport'

vi.mock('../auth/authenticatedFetch', () => ({ authenticatedFetch: (...args: unknown[]) => fetch(...args as Parameters<typeof fetch>) }))
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })

const summary = (overrides: Partial<ProjectContext['summary']> = {}): ProjectContext['summary'] => ({
  phase: 'pilot', extractionCount: 0, extractedSourceDocumentCount: 0, reviewedSourceDocumentCount: 0, staleSourceDocumentCount: 0,
  pendingExtractionSourceDocumentCount: 4, currentSchemaRevisionId: '51000000-0000-4000-8004-000000000001', schemaStabilised: false,
  currentSchemaRevisionReviewed: false, lastActivityAt: '2026-11-01T00:00:00.000Z', runningBatch: null, ...overrides })
const actions = (): ProjectBatchActions => ({ extract: vi.fn(), review: vi.fn(), upload: vi.fn(),
  exported: { projectContextId: '51000000-0000-4000-8000-000000000001', documents: [], name: 'Letters' } })
const approved = (overrides: Partial<ProjectContext['summary']> = {}) =>
  summary({ phase: 'batch', schemaStabilised: true, currentSchemaRevisionReviewed: true, pendingExtractionSourceDocumentCount: 2,
    extractedSourceDocumentCount: 2, reviewedSourceDocumentCount: 2, ...overrides })

describe('ProjectStatus', () => {
  it('leaves the workflow to the chat until the template is approved', () => {
    const onContinue = vi.fn()
    render(<ProjectStatus summary={summary()} onContinue={onContinue} batch={actions()} />)
    expect(screen.getByText('Next in the chat: Try template on a few documents')).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Batch extraction' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Continue in chat/ }))
    expect(onContinue).toHaveBeenCalledOnce()
  })

  it('once approved, extracts the documents left, uploads more, and keeps the way to change the template (ADR 0041)', () => {
    const batch = actions(), onContinue = vi.fn()
    render(<ProjectStatus summary={approved()} onContinue={onContinue} batch={batch} />)
    expect(screen.getByText('Next: Extract 2 documents')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Continue in chat/ })).not.toBeInTheDocument()
    const group = screen.getByRole('group', { name: 'Batch extraction' })
    fireEvent.click(within(group).getByRole('button', { name: 'Extract 2 documents' }))
    expect(batch.extract).toHaveBeenCalledOnce()
    fireEvent.click(within(group).getByRole('button', { name: 'Upload more documents' }))
    expect(batch.upload).toHaveBeenCalledOnce()
    fireEvent.click(within(group).getByRole('button', { name: /Change the template in the chat/ }))
    expect(onContinue).toHaveBeenCalledOnce()
  })

  it('reviews in the grid, and exports once a document is reviewed', () => {
    const batch = actions()
    const { rerender } = render(<ProjectStatus summary={approved({ phase: 'review', pendingExtractionSourceDocumentCount: 0, extractedSourceDocumentCount: 4,
      reviewedSourceDocumentCount: 0 })} onContinue={null} batch={batch} />)
    expect(screen.getByText('Next: Review 4 results')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Review in grid' }))
    expect(batch.review).toHaveBeenCalledOnce()
    expect(screen.getByRole('button', { name: 'Export results…' })).toBeDisabled()
    // Every document reviewed: the export leads.
    rerender(<ProjectStatus summary={approved({ phase: 'review', pendingExtractionSourceDocumentCount: 0, extractedSourceDocumentCount: 4,
      reviewedSourceDocumentCount: 4 })} onContinue={null} batch={batch} />)
    expect(screen.getByText('Every document is extracted and reviewed.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Review in grid' })).not.toBeInTheDocument()
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ extractionSchemas: [] })))
    fireEvent.click(screen.getByRole('button', { name: 'Export results…' }))
    expect(screen.getByRole('dialog', { name: 'Export options' })).toBeInTheDocument()
  })

  it('offers export for saved cuts of this revision independently of live reviews', () => {
    const { rerender } = render(<ProjectStatus summary={approved({ reviewedSourceDocumentCount: 0,
      exportableSourceDocumentCount: 1 })} onContinue={null} batch={actions()} />)
    expect(screen.getByRole('button', { name: 'Export results…' })).toBeEnabled()
    rerender(<ProjectStatus summary={approved({ reviewedSourceDocumentCount: 1,
      exportableSourceDocumentCount: 0 })} onContinue={null} batch={actions()} />)
    expect(screen.getByRole('button', { name: 'Export results…' })).toBeDisabled()
  })

  it('distinguishes a first approval from re-approving a new draft in the same template', () => {
    const original = summary({ phase: 'approve', currentSchemaRevisionReviewed: true })
    const { rerender } = render(<ProjectStatus summary={original} onContinue={vi.fn()} batch={actions()} />)
    expect(screen.getByText('Next in the chat: Approve template')).toBeInTheDocument()
    rerender(<ProjectStatus summary={{ ...original, hasStabilisedSibling: true }} onContinue={vi.fn()} batch={actions()} />)
    expect(screen.getByText('Next in the chat: Re-approve template')).toBeInTheDocument()
  })

  it('sends a re-approval back to the chat', () => {
    render(<ProjectStatus summary={approved({ phase: 'review', schemaStabilised: false })} onContinue={vi.fn()} batch={actions()} />)
    expect(screen.getByText('Next in the chat: Re-approve template')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Continue in chat/ })).toBeInTheDocument()
  })

  it.each(['paused', 'progress'] as const)('leaves another batch available when the current estimate is %s', estimateBasis => {
    const batch = actions()
    render(<ProjectStatus summary={approved({ runningBatch: { memberCount: 2, completedMemberCount: 0, estimateBasis } })}
      onContinue={null} batch={batch} />)
    fireEvent.click(screen.getByRole('button', { name: 'Extract 2 documents' }))
    expect(batch.extract).toHaveBeenCalledOnce()
  })

  it('appends live running-batch ETA on one line, ticks down, and omits it when paused or null', async () => {
    vi.useFakeTimers()
    const baseNow = Date.parse('2026-11-01T10:00:00.000Z')
    vi.setSystemTime(baseNow)
    const { rerender } = render(
      <ProjectStatus
        summary={approved({
          runningBatch: {
            completedMemberCount: 3,
            memberCount: 8,
            estimatedCompletionAt: new Date(baseNow + 2 * 60_000).toISOString(),
            estimateBasis: 'fallback',
          },
        })}
        onContinue={null}
        batch={actions()}
      />,
    )
    expect(screen.getByText('Extraction running · 3/8 · about 2 min left')).toBeInTheDocument()
    expect(screen.getAllByText(/Extraction running/)).toHaveLength(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(75_000)
    })
    expect(screen.getByText('Extraction running · 3/8 · less than a minute left')).toBeInTheDocument()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(screen.getByText('Extraction running · 3/8 · taking longer than estimated')).toBeInTheDocument()

    rerender(
      <ProjectStatus
        summary={approved({
          runningBatch: {
            completedMemberCount: 3,
            memberCount: 8,
            estimatedCompletionAt: null,
            estimateBasis: 'paused',
          },
        })}
        onContinue={null}
        batch={actions()}
      />,
    )
    expect(screen.getByText('Extraction paused · 3/8')).toBeInTheDocument()
  })
})
