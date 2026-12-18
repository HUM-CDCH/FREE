// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { SchemaRevisionSummary } from '../../shared/schemaRevision.contract'
import { ExtractionSchemaHasExtractionsError } from '../schemaRevisions'
import ProjectTemplates from './ProjectTemplates'
import { ProjectIngestions } from './ProjectImports'

afterEach(cleanup)

const createdAt = '2026-01-01T00:00:00Z'

it('loads only expanded history and ignores the superseded response when the template advances', async () => {
  const first = Promise.withResolvers<SchemaRevisionSummary[]>()
  const listSchemaRevisions = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue([
    { schemaRevisionId: 'second', revisionNumber: 2, summary: 'Updated model', createdAt },
  ])
  const view = (head: string) => (
    <ProjectTemplates
      schemas={[{ id: 'template', name: 'Books', latestRevisionId: head, createdAt }]}
      projectContextId="project"
      syncVersion={0}
      historyLimit={50}
      durableApi={{ listSchemaRevisions, getSchemaRevision: vi.fn() }}
      projectApi={{}}
      onRenamed={vi.fn()}
      onDeleted={vi.fn()}
    />
  )
  const { rerender } = render(view('first'))
  expect(listSchemaRevisions).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('Show version history'))
  expect(listSchemaRevisions).toHaveBeenCalledWith('project', 'template', 50, expect.any(AbortSignal))
  const signal = listSchemaRevisions.mock.calls[0]![3] as AbortSignal
  rerender(view('second'))
  expect(signal.aborted).toBe(true)
  expect(await screen.findByText('v2')).toBeVisible()
  await act(async () => first.resolve([]))
  expect(screen.getByText('v2')).toBeVisible()
  fireEvent.click(screen.getByText('Hide version history'))
  fireEvent.click(screen.getByText('Show version history'))
  expect(listSchemaRevisions).toHaveBeenCalledTimes(2)
})

it('retries a retained PDF once, shows only the public failure and requests a file when the PDF is gone', async () => {
  const pending = Promise.withResolvers<void>()
  const onRetry = vi.fn(() => pending.promise)
  const onUpload = vi.fn()
  const failed = { status: 'failed' as const, failure: { code: 'failed', message: 'Failed' }, createdAt, completedAt: createdAt }
  render(
    <ul>
      <ProjectIngestions
        ingestions={[
          { ...failed, workflowId: 'retained', name: 'book.pdf', retryable: true },
          { ...failed, workflowId: 'gone', name: 'page.pdf' },
        ]}
        nowMs={0}
        onRetry={onRetry}
        onUpload={onUpload}
        onDismiss={vi.fn()}
        explainError={() => 'Please retry later'}
      />
    </ul>,
  )
  const retry = screen.getByLabelText('Retry book.pdf')
  fireEvent.click(retry)
  expect(retry).toBeDisabled()
  expect(screen.getByLabelText('Dismiss book.pdf')).toBeDisabled()
  expect(onRetry).toHaveBeenCalledExactlyOnceWith('retained')
  fireEvent.click(screen.getByLabelText('Upload page.pdf again'))
  expect(onUpload).toHaveBeenCalledOnce()
  await act(async () => pending.reject(new Error('private diagnostic')))
  expect(screen.getByRole('alert')).toHaveTextContent('Please retry later')
  expect(screen.queryByText('private diagnostic')).not.toBeInTheDocument()
  expect(retry).toBeEnabled()
})

it.each([false, true])('requires explicit host support for force deletion (%s)', async allowForceDelete => {
  const remove = vi.fn().mockRejectedValueOnce(new ExtractionSchemaHasExtractionsError()).mockResolvedValue(undefined)
  const onDeleted = vi.fn()
  render(
    <ProjectTemplates
      schemas={[{ id: 'template', name: 'Books', createdAt }]}
      projectContextId="project"
      syncVersion={0}
      durableApi={{ listSchemaRevisions: vi.fn(), getSchemaRevision: vi.fn() }}
      projectApi={{ deleteExtractionSchema: remove }}
      allowForceDelete={allowForceDelete}
      explainError={() => 'Template still in use'}
      onRenamed={vi.fn()}
      onDeleted={onDeleted}
    />,
  )
  fireEvent.click(screen.getByText('Delete'))
  expect(remove).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('Delete permanently'))
  await screen.findByRole('alert', { hidden: true })
  expect(remove).toHaveBeenCalledExactlyOnceWith('project', 'template', { force: false })
  expect(onDeleted).not.toHaveBeenCalled()
  if (allowForceDelete) {
    await act(async () => { fireEvent.click(screen.getByText('Delete anyway')) })
    expect(remove).toHaveBeenLastCalledWith('project', 'template', { force: true })
    expect(onDeleted).toHaveBeenCalledExactlyOnceWith('template')
  } else {
    expect(screen.queryByText('Delete anyway')).not.toBeInTheDocument()
    expect(screen.getByText('Template still in use')).toBeInTheDocument()
  }
})
