// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BatchExtraction } from '../../shared/batchExtraction.contract'
import { BatchExtractionHistory, BatchExtractionMembers } from './BatchExtractionScreens'

afterEach(cleanup)
const batch: BatchExtraction = {
  batchExtractionId: '51000000-0000-4000-8007-000000000001',
  projectContextId: '51000000-0000-4000-8000-000000000001',
  schemaRevisionId: '51000000-0000-4000-8004-000000000001',
  extractionSchemaId: '51000000-0000-4000-8003-000000000001',
  extractionSchemaName: 'Places', schemaRevisionNumber: 1, strategy: 'ARTICLE',
  executionStatus: 'RUNNING', createdAt: '2026-10-04T10:00:00.000Z', trial: true,
  members: ['PAUSED', 'FAILED', 'STOPPED', 'COMPLETED'].map((executionStatus, index) => ({
    extractionId: `51000000-0000-4000-8006-00000000000${index + 1}`,
    sourceDocumentId: `51000000-0000-4000-8001-00000000000${index + 1}`,
    sourceRepresentationRevisionId: `51000000-0000-4000-8002-00000000000${index + 1}`,
    executionStatus: executionStatus as BatchExtraction['members'][number]['executionStatus'],
    completed: executionStatus === 'COMPLETED',
    reviewable: true, missingCount: 0, currentReview: null,
  })),
}

it('reports retained member states without claiming completed research review', () => {
  render(<BatchExtractionHistory batches={[batch]} onOpen={vi.fn()} />)
  expect(screen.getByText('1 paused · 1 failed · 1 stopped · 1 completed')).toBeVisible()
  expect(screen.queryByText('Reviewed')).not.toBeInTheDocument()
  expect(screen.queryByText(/Running ·/)).not.toBeInTheDocument()
})

it('marks a round Trial as the server says, whatever its size', () => {
  const members = (count: number): BatchExtraction['members'] =>
    Array.from({ length: count }, (_, index) => ({
      extractionId: `51000000-0000-4000-8006-${String(index + 1).padStart(12, '0')}`,
      sourceDocumentId: `51000000-0000-4000-8001-${String(index + 1).padStart(12, '0')}`,
      sourceRepresentationRevisionId: `51000000-0000-4000-8002-${String(index + 1).padStart(12, '0')}`,
      executionStatus: 'COMPLETED' as const,
      completed: true,
      reviewable: true,
      missingCount: 0,
      currentReview: null,
    }))

  // The server says whether the round came before the approval: a small batch after it is no trial.
  render(<BatchExtractionHistory batches={[{ ...batch, trial: false, members: members(2) }, { ...batch, batchExtractionId: 'trial',
    trial: true, members: members(2) }]} onOpen={vi.fn()} />)
  expect(screen.getAllByText('Trial')).toHaveLength(1)
})

it('opens every retained member and keeps typed review on its member route', () => {
  const onOpenMember = vi.fn(), onOpenGridReview = vi.fn()
  render(<BatchExtractionMembers batch={batch}
    pinnedSchemaFailure={null} hasSuccessfulResult coverageMessage={null} opening={false}
    canRunAgain={false} runAgainRefusal={null} runAgainMethod={null}
    documentName={(id) => id} exportSchemaNodes={[]} onExport={vi.fn()} onRetrySchema={vi.fn()} onRunAgain={vi.fn()} onOpenGridReview={onOpenGridReview}
    onOpenMember={onOpenMember} />)
  expect(screen.getByRole('button', { name: 'Export' })).toBeEnabled()
  // Each member keeps its own review; the grid shows the completed ones side by side.
  fireEvent.click(screen.getByRole('button', { name: 'Review in grid' }))
  expect(onOpenGridReview).toHaveBeenCalledOnce()
  for (const member of batch.members) {
    const button = screen.getByRole('button', { name: new RegExp(member.sourceDocumentId) })
    expect(button).toBeEnabled()
    fireEvent.click(button)
    expect(onOpenMember).toHaveBeenLastCalledWith(member.sourceDocumentId, member.extractionId)
  }
})

describe('the settled batch outcome', () => {
  const review = { snapshotVersion: 1, feedbackVersion: 0, createdAt: '2026-10-05T10:00:00.000Z', schemaRevisionId: batch.schemaRevisionId }
  const collection = (count: number, reviewed: number, status: 'COMPLETED' | 'FAILED' = 'COMPLETED'): BatchExtraction => ({
    ...batch, executionStatus: 'COMPLETED', trial: false,
    members: Array.from({ length: count }, (_, index) => ({
      extractionId: `51000000-0000-4000-8006-${String(index + 1).padStart(12, '0')}`,
      sourceDocumentId: `51000000-0000-4000-8001-${String(index + 1).padStart(12, '0')}`,
      sourceRepresentationRevisionId: `51000000-0000-4000-8002-${String(index + 1).padStart(12, '0')}`,
      executionStatus: index === 0 ? status : 'COMPLETED',
      completed: index !== 0 || status === 'COMPLETED',
      reviewable: true,
      currentReview: index < reviewed ? review : null,
    })) as BatchExtraction['members'],
  })
  const show = (shown: BatchExtraction, newest: ReadonlySet<string> | null = null, onOpenMember = vi.fn()) => render(<BatchExtractionMembers batch={shown}
    pinnedSchemaFailure={null} hasSuccessfulResult coverageMessage={null} opening={false}
    canRunAgain={false} runAgainRefusal={null} runAgainMethod={null}
    documentName={(id) => id} exportSchemaNodes={[]} onExport={vi.fn()} onRetrySchema={vi.fn()} onRunAgain={vi.fn()} onOpenGridReview={vi.fn()}
    onOpenMember={onOpenMember} newest={newest} />)

  it('says what is left to review before the batch is done', () => {
    show(collection(6, 2))
    expect(screen.getByRole('status', { name: 'Batch Extraction outcome' })).toHaveTextContent('2 of 6 documents reviewed')
    expect(screen.queryByText('Batch Extraction complete')).not.toBeInTheDocument()
  })

  it('leaves out of the outcome a member whose document was run again since, and says so on its row', () => {
    // Six members, five reviewed; the sixth's document has a newer run, which is the one to review.
    const shown = collection(6, 5)
    const sixth = shown.members[5]!
    const onOpenMember = vi.fn()
    show(shown, new Set(shown.members.slice(0, 5).map((member) => member.extractionId)), onOpenMember)
    expect(screen.getByRole('status', { name: 'Batch Extraction outcome' })).toHaveTextContent('Batch Extraction complete')
    expect(screen.getByText('This document has a newer run. Open it to review that one.')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: new RegExp(sixth.sourceDocumentId) }))
    expect(onOpenMember).toHaveBeenCalledWith(sixth.sourceDocumentId, undefined)
    cleanup()
    // Reviewed before its document was run again: it still counts as reviewed.
    show(collection(6, 6), new Set(shown.members.slice(0, 5).map((member) => member.extractionId)))
    expect(screen.getByRole('status', { name: 'Batch Extraction outcome' })).toHaveTextContent('Batch Extraction complete')
  })

  it('names documents that were not extracted first', () => {
    show(collection(6, 0, 'FAILED'))
    expect(screen.getByRole('status', { name: 'Batch Extraction outcome' })).toHaveTextContent('1 of 6 documents not extracted')
  })

  it('calls a fully extracted and reviewed batch complete and leads to the export', () => {
    show(collection(6, 6))
    expect(screen.getByRole('status', { name: 'Batch Extraction outcome' })).toHaveTextContent('Batch Extraction complete')
    expect(screen.getByRole('button', { name: 'Export' }).className).toContain('bg-green')
  })

  it('leaves a pilot round and a running batch without an outcome', () => {
    const pilot = show({ ...collection(3, 3), trial: true })
    expect(screen.queryByRole('status', { name: 'Batch Extraction outcome' })).not.toBeInTheDocument()
    pilot.unmount()
    show(batch)
    expect(screen.queryByRole('status', { name: 'Batch Extraction outcome' })).not.toBeInTheDocument()
  })
})

it('offers Stop while a member is still at work, and none once every member finished or failed', () => {
  const props = { pinnedSchemaFailure: null, hasSuccessfulResult: true, coverageMessage: null, opening: false, canRunAgain: false,
    runAgainRefusal: null, runAgainMethod: null, documentName: (id: string) => id, exportSchemaNodes: [], onExport: vi.fn(),
    onRetrySchema: vi.fn(), onRunAgain: vi.fn(), onOpenGridReview: vi.fn(), onOpenMember: vi.fn() }
  const onStop = vi.fn()
  const view = render(<BatchExtractionMembers batch={batch} {...props} onStop={onStop} />)
  fireEvent.click(screen.getByRole('button', { name: '■ Stop' }))
  expect(onStop).toHaveBeenCalledOnce()
  view.rerender(<BatchExtractionMembers batch={batch} {...props} onStop={onStop} stopping />)
  expect(screen.getByRole('button', { name: 'Stopping…' })).toBeDisabled()
  const settled = { ...batch, members: batch.members.filter((member) => member.executionStatus !== 'PAUSED') }
  view.rerender(<BatchExtractionMembers batch={settled} {...props} onStop={onStop} />)
  expect(screen.queryByRole('button', { name: '■ Stop' })).not.toBeInTheDocument()
})

describe('live batch ETA display', () => {
  const nowMs = Date.parse('2026-10-04T10:01:00.000Z')
  const computedAt = '2026-10-04T10:01:00.000Z'
  const liveBatch = (
    statuses: BatchExtraction['members'][number]['executionStatus'][],
    estimate: BatchExtraction['estimate'],
  ): BatchExtraction => ({
    ...batch,
    executionStatus: 'RUNNING',
    members: statuses.map((executionStatus, index) => ({
      extractionId: `51000000-0000-4000-8006-${String(index + 1).padStart(12, '0')}`,
      sourceDocumentId: `51000000-0000-4000-8001-${String(index + 1).padStart(12, '0')}`,
      sourceRepresentationRevisionId: `51000000-0000-4000-8002-${String(index + 1).padStart(12, '0')}`,
      executionStatus,
      completed: executionStatus === 'COMPLETED',
      reviewable: false,
      missingCount: 0,
      currentReview: null,
      estimate: {
        remainingMs: 120_000,
        estimatedTotalMs: 180_000,
        queueAheadCount: index,
        basis: 'calibration',
        computedAt,
      },
    })),
    estimate,
  })

  it('keeps StatusLine label intact and renders live ETA in a sibling span aria-live="off" in History', () => {
    const running = liveBatch(['COMPLETED', 'RUNNING'], {
      remainingMs: 6 * 60_000,
      estimatedTotalMs: 7 * 60_000,
      queueAheadCount: 0,
      basis: 'calibration',
      computedAt,
    })
    const { rerender } = render(<BatchExtractionHistory batches={[running]} now={nowMs} onOpen={vi.fn()} />)
    const label = screen.getByText('1 completed · 1 running')
    expect(label.nextElementSibling).toHaveAttribute('aria-live', 'off')
    expect(label.nextElementSibling).toHaveTextContent('· about 6 min left')

    // All queued uses "done in ..." and fallback appends " · rough estimate".
    const queuedFallback = liveBatch(['QUEUED', 'QUEUED'], {
      remainingMs: 17 * 60_000,
      estimatedTotalMs: 17 * 60_000,
      queueAheadCount: 1,
      basis: 'fallback',
      computedAt,
    })
    rerender(<BatchExtractionHistory batches={[queuedFallback]} now={nowMs} onOpen={vi.fn()} />)
    const queuedLabel = screen.getByText('2 queued')
    expect(queuedLabel.nextElementSibling).toHaveAttribute('aria-live', 'off')
    expect(queuedLabel.nextElementSibling).toHaveTextContent('· done in about 17 min · rough estimate')

    // Overdue shows "taking longer than estimated".
    rerender(<BatchExtractionHistory batches={[running]} now={nowMs + 7 * 60_000} onOpen={vi.fn()} />)
    expect(screen.getByText('1 completed · 1 running').nextElementSibling).toHaveTextContent(
      '· taking longer than estimated',
    )

    // Paused / null renders no estimate fragment.
    const paused = liveBatch(['PAUSED', 'COMPLETED'], {
      remainingMs: null,
      estimatedTotalMs: null,
      queueAheadCount: 0,
      basis: 'paused',
      computedAt,
    })
    rerender(<BatchExtractionHistory batches={[paused]} now={nowMs} onOpen={vi.fn()} />)
    expect(screen.getByText('1 paused · 1 completed')).toBeVisible()
    expect(screen.queryByText(/left|done in|taking longer|rough estimate/)).not.toBeInTheDocument()
  })

  it('shows the live ETA in BatchExtractionMembers header and keeps member rows free of estimates', () => {
    const running = liveBatch(['QUEUED', 'RUNNING'], {
      remainingMs: 4 * 60_000,
      estimatedTotalMs: 5 * 60_000,
      queueAheadCount: 0,
      basis: 'fallback',
      computedAt,
    })
    render(
      <BatchExtractionMembers
        batch={running}
        now={nowMs}
        pinnedSchemaFailure={null}
        hasSuccessfulResult={false}
        coverageMessage={null}
        opening={false}
        canRunAgain={false}
        runAgainRefusal={null}
        runAgainMethod={null}
        documentName={(id) => id}
        exportSchemaNodes={[]}
        onExport={vi.fn()}
        onRetrySchema={vi.fn()}
        onRunAgain={vi.fn()}
        onOpenGridReview={vi.fn()}
        onOpenMember={vi.fn()}
      />,
    )
    const label = screen.getByText('1 queued · 1 running')
    expect(label.nextElementSibling).toHaveAttribute('aria-live', 'off')
    expect(label.nextElementSibling).toHaveTextContent('· about 4 min left · rough estimate')
    // One estimate per screen: member rows keep only StatusPill (no per-row "about 2 min left").
    expect(screen.getAllByText(/about .* left/)).toHaveLength(1)
  })
})
