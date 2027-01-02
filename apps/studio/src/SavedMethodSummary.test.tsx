// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { SavedMethodSummary } from './SavedMethodSummary'

afterEach(cleanup)
const ready = { status: 'ready' as const, config: {} as never }

it('shows the saved method it will submit, expandable', () => {
  render(<SavedMethodSummary saved={ready} conflict={null} onRefresh={vi.fn()}
    method={{ models: { fields: 'instruct' }, settings: { reader: 'vision-v1' } }} />)
  expect(screen.getByText('Field values: instruct · Reasoning: deployment default')).toBeVisible()
  fireEvent.click(screen.getByText('Extraction settings: PDF page reader'))
  expect(screen.getByText('Page images from the original PDF')).toBeVisible()
  expect(screen.getByText(/reasoning model receives pages/)).toBeVisible()
  expect(screen.queryByText(/Advanced tab/)).not.toBeInTheDocument()
})

it('opens with a warning for a text-only saved model', () => {
  render(<SavedMethodSummary saved={ready} conflict={null} onRefresh={vi.fn()}
    method={{ models: { fields: 'nuextract' }, settings: { reader: 'vision-v1' } }} />)
  expect(screen.getByRole('alert')).toBeVisible()
  expect(screen.getByRole('alert')).toHaveTextContent('Choose a model that accepts images')
})

it('a stale preview opens with the refusal and a refresh', () => {
  const onRefresh = vi.fn()
  render(<SavedMethodSummary saved={ready} method={{ models: null, settings: { reader: 'vision-v1' } }}
    conflict="Your saved extraction settings changed after this summary was shown. Nothing was started; review the updated summary and start again."
    onRefresh={onRefresh} />)
  expect(screen.getByRole('alert')).toHaveTextContent('Nothing was started')
  fireEvent.click(screen.getByRole('button', { name: 'Refresh summary' }))
  expect(onRefresh).toHaveBeenCalledOnce()
})

it('an unreadable configuration offers a retry and says nothing can start', () => {
  const onRefresh = vi.fn()
  render(<SavedMethodSummary saved={{ status: 'error', message: 'x' }} method={null} conflict={null} onRefresh={onRefresh} />)
  expect(screen.getByRole('alert')).toHaveTextContent('Nothing can start until they load.')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(onRefresh).toHaveBeenCalledOnce()
})

