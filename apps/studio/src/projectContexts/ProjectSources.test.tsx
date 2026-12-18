// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import ProjectSources from './ProjectSources'

afterEach(cleanup)

it('keeps the previous PDF readable during a reread and locks only conflicting actions on that document', () => {
  const handlers = { onOpen: vi.fn(), onReprocess: vi.fn(), onDelete: vi.fn(), onDownload: vi.fn() }
  const sources = (reprocessing: boolean) => (
    <ProjectSources
      {...handlers}
      controls={null}
      picker={{ open: vi.fn() }}
      documents={[
        { sourceDocumentId: 'old', name: 'Paper.pdf', reprocessing },
        { sourceDocumentId: 'other', name: 'Other.pdf' },
      ]}
    />
  )
  const { rerender } = render(sources(true))
  fireEvent.click(screen.getByRole('button', { name: 'Paper.pdf' }))
  expect(handlers.onOpen).toHaveBeenCalledWith(expect.objectContaining({ sourceDocumentId: 'old' }))
  fireEvent.click(screen.getByLabelText('Actions for Paper.pdf'))
  expect(screen.getByLabelText('Reprocess Paper.pdf')).toBeDisabled()
  expect(screen.getByLabelText('Delete Source Document Paper.pdf')).toBeDisabled()
  fireEvent.click(screen.getByLabelText('Download Paper.pdf'))
  expect(handlers.onDownload).toHaveBeenCalledWith('old', 'Paper.pdf')
  expect(screen.getByLabelText('Reprocess Other.pdf')).toBeEnabled()
  expect(screen.getByLabelText('Delete Source Document Other.pdf')).toBeEnabled()

  rerender(sources(false))
  expect(screen.getByLabelText('Reprocess Paper.pdf')).toBeEnabled()
  expect(screen.getByLabelText('Delete Source Document Paper.pdf')).toBeEnabled()
})
