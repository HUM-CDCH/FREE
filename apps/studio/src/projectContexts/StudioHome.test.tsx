// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { StudioHome } from './StudioHome'
import { provisionalSummary } from './transport'

const loadBranch = vi.fn()
const createdAt = '2026-01-01T00:00:00Z'
const projects = Array.from({ length: 60 }, (_, i) => ({
  projectContextId: String(i), name: `Project ${i}`, createdAt,
  sourceDocumentCount: 1, summary: provisionalSummary(createdAt, 1),
}))
const listing = { projects, pinned: new Set<string>() }
const togglePin = (id: string) => {
  listing.pinned = new Set([id])
  listing.projects = projects.toSorted((a, b) => Number(b.projectContextId === id) - Number(a.projectContextId === id))
}
vi.mock('./useProjectContexts', () => ({
  useProjectContexts: () => ({ ...listing, recentActivity: [], listState: { status: 'ready' }, branches: {}, loadBranch, togglePin }),
}))
const fetchSearch = vi.fn()
afterEach(cleanup)
vi.mock('../auth/authenticatedFetch.ts', () => ({
  authenticatedFetch: (...args: unknown[]) => fetchSearch(...args),
}))

it('searches once across 60 cold projects and opens the returned document', async () => {
  const match = {
    projectContextId: '51000000-0000-4000-8000-000000000001', projectName: 'Letters',
    sourceDocumentId: '51000000-0000-4000-8000-000000000002', name: 'Report.pdf',
  }
  fetchSearch.mockResolvedValueOnce(Response.json({ total: 1, documents: [match] }))
  const open = vi.fn()
  render(<StudioHome onNavigate={vi.fn()} onOpenSourceDocument={open} />)
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Report' } })
  expect(loadBranch.mock.calls.length).toBe(0)
  fireEvent.click(await screen.findByRole('button', { name: /Report.pdf/ }))
  expect(fetchSearch.mock.calls.map(([url]) => url)).toEqual(['/api/source-document-search?q=Report&page=0'])
  expect(open).toHaveBeenCalledWith(match.projectContextId, match.sourceDocumentId, match.name)
})

it('moves focus to the row that takes the place of one pinned away to the first page', () => {
  Element.prototype.scrollTo = vi.fn() // jsdom has none
  const { rerender } = render(<StudioHome onNavigate={vi.fn()} onOpenSourceDocument={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: 'Next' }))
  const pin = screen.getByRole('button', { name: 'Pin Project 20' })
  pin.focus()
  fireEvent.click(pin)
  rerender(<StudioHome onNavigate={vi.fn()} onOpenSourceDocument={vi.fn()} />)
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Pin Project 19' }))
})
