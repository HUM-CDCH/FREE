// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SchemaRevision } from '../../shared/schemaRevision.contract'
import { notifySchemaMutation } from '../schemaRevisions'
import { ProjectContextsProvider } from './ProjectContextsProvider'
import { useProjectContexts } from './useProjectContexts'

const PROJECT_ID = '51000000-0000-4000-8000-000000000001'
const SCHEMA_ID = '51000000-0000-4000-8003-000000000001'
const REV_1 = '51000000-0000-4000-8004-000000000001'
const REV_2 = '51000000-0000-4000-8004-000000000002'

function makeSummary(overrides: Record<string, unknown> = {}) {
  return {
    phase: 'pilot' as const,
    extractionCount: 1,
    extractedSourceDocumentCount: 1,
    reviewedSourceDocumentCount: 1,
    staleSourceDocumentCount: 0,
    pendingExtractionSourceDocumentCount: 0,
    currentSchemaRevisionId: REV_1,
    schemaStabilised: false,
    currentSchemaRevisionReviewed: true,
    lastActivityAt: '2026-08-14T10:00:00.000Z',
    runningBatch: null,
    ...overrides,
  }
}

function makeProjectResponse(summaryOverrides: Record<string, unknown> = {}) {
  return Response.json({
    projectContexts: [
      {
        projectContextId: PROJECT_ID,
        name: 'Places Project',
        createdAt: '2026-08-14T09:00:00.000Z',
        sourceDocumentCount: 2,
        summary: makeSummary(summaryOverrides),
      },
    ],
    recentActivity: [],
  })
}

function makeRevision(overrides: Partial<SchemaRevision> = {}): SchemaRevision {
  return {
    schemaRevisionId: REV_2,
    extractionSchemaId: SCHEMA_ID,
    revisionNumber: 2,
    origin: 'researcher-edit',
    createdAt: '2026-08-14T11:00:00.000Z',
    stabilisedAt: null,
    recordDescription: 'One place.',
    recordScope: 'document',
    schemaNodes: [{ id: 'place', name: 'place', type: 'string' }],
    ...overrides,
  }
}

function SummaryObserver({
  onContext,
}: {
  onContext?: (value: ReturnType<typeof useProjectContexts>) => void
}) {
  const ctx = useProjectContexts()
  onContext?.(ctx)
  const summary = ctx.projects.find((p) => p.projectContextId === PROJECT_ID)?.summary
  return (
    <div data-testid="summary">
      {summary
        ? `${summary.currentSchemaRevisionId ?? 'null'}|${String(summary.schemaStabilised)}|${String(summary.currentSchemaRevisionReviewed)}`
        : 'missing'}
    </div>
  )
}

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('ProjectContextsProvider schema sync', () => {
  it('shows the chosen template summary after a refresh, a remount and deletion', async () => {
    let both = true
    vi.stubGlobal('fetch', vi.fn(async () => {
      const newest = makeSummary({ currentSchemaRevisionId: REV_2, currentSchemaRevisionReviewed: false })
      const older = makeSummary({ schemaStabilised: true })
      const project = (await makeProjectResponse().json()).projectContexts[0]
      return Response.json({ projectContexts: [{ ...project, summary: newest, templateSummaries: [
        { extractionSchemaId: '51000000-0000-4000-8003-000000000002', name: 'B', revisionNumber: 1, summary: newest },
        ...(both ? [{ extractionSchemaId: SCHEMA_ID, name: 'A', revisionNumber: 2, summary: older }] : []),
      ] }], recentActivity: [] })
    }))
    let context!: ReturnType<typeof useProjectContexts>
    const mount = () => render(<ProjectContextsProvider><SummaryObserver onContext={ctx => { context = ctx }} /></ProjectContextsProvider>)
    const first = mount()
    await screen.findByText(`${REV_2}|false|false`)
    act(() => context.selectTemplate!(PROJECT_ID, SCHEMA_ID))
    expect(screen.getByTestId('summary')).toHaveTextContent(`${REV_1}|true|true`)
    first.unmount()
    mount()
    await screen.findByText(`${REV_1}|true|true`)
    both = false
    act(() => context.refreshProjects())
    await screen.findByText(`${REV_2}|false|false`)
  })

  it('does not make a late save on A the project default over B during refresh', async () => {
    const newest = makeSummary({ currentSchemaRevisionId: REV_2, currentSchemaRevisionReviewed: false })
    const older = makeSummary({ schemaStabilised: true })
    const project = (await makeProjectResponse().json()).projectContexts[0]
    const pending = Promise.withResolvers<Response>()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({
      projectContexts: [{ ...project, summary: newest, templateSummaries: [
        { extractionSchemaId: '51000000-0000-4000-8003-000000000002', name: 'B', revisionNumber: 1, summary: newest },
        { extractionSchemaId: SCHEMA_ID, name: 'A', revisionNumber: 1, summary: older },
      ] }], recentActivity: [],
    })).mockReturnValue(pending.promise))
    let context!: ReturnType<typeof useProjectContexts>
    render(<ProjectContextsProvider><SummaryObserver onContext={ctx => { context = ctx }} /></ProjectContextsProvider>)
    await screen.findByText(`${REV_2}|false|false`)
    const edited = '51000000-0000-4000-8004-000000000003'
    act(() => notifySchemaMutation({ projectContextId: PROJECT_ID, kind: 'revision', extractionSchemaId: SCHEMA_ID,
      schemaRevisionId: edited, revision: makeRevision({ schemaRevisionId: edited }) }))
    expect(screen.getByTestId('summary')).toHaveTextContent(`${REV_2}|false|false`)
    act(() => context.selectTemplate!(PROJECT_ID, SCHEMA_ID))
    expect(screen.getByTestId('summary')).toHaveTextContent(`${edited}|false|true`)
    act(() => notifySchemaMutation({ projectContextId: PROJECT_ID, kind: 'stabilised', schemaRevisionId: edited }))
    expect(screen.getByTestId('summary')).toHaveTextContent(`${edited}|true|true`)
  })

  it('deduplicates focus refreshes while a list read is in flight, without a standalone focus listener', async () => {
    const addEventListener = vi.spyOn(window, 'addEventListener')
    const initialRead = Promise.withResolvers<Response>()
    const focusRead = Promise.withResolvers<Response>()
    let reads = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        reads += 1
        if (reads === 1) return initialRead.promise
        if (reads === 2) return focusRead.promise
        return Promise.resolve(makeProjectResponse())
      }),
    )

    render(
      <ProjectContextsProvider>
        <SummaryObserver />
      </ProjectContextsProvider>,
    )

    // Only the shared schemaRevisions hub registers a window focus listener.
    expect(addEventListener.mock.calls.filter(([type]) => type === 'focus')).toHaveLength(1)
    expect(reads).toBe(1)

    // Focus while initial read is still in flight is deduped.
    window.dispatchEvent(new Event('focus'))
    expect(reads).toBe(1)

    await act(async () => {
      initialRead.resolve(makeProjectResponse())
      await initialRead.promise
    })
    expect(screen.getByTestId('summary')).toHaveTextContent(`${REV_1}|false|true`)

    // Wait past schemaRevisions' 50ms focus dedupe window, then focus while idle -> triggers refresh.
    await new Promise((resolve) => setTimeout(resolve, 70))
    window.dispatchEvent(new Event('focus'))
    await waitFor(() => expect(reads).toBe(2))

    // Second focus while the refresh is in flight is deduped.
    await new Promise((resolve) => setTimeout(resolve, 70))
    window.dispatchEvent(new Event('focus'))
    expect(reads).toBe(2)

    await act(async () => {
      focusRead.resolve(makeProjectResponse({ schemaStabilised: true }))
      await focusRead.promise
    })
    await waitFor(() =>
      expect(screen.getByTestId('summary')).toHaveTextContent(`${REV_1}|true|true`),
    )
  })

  it('never drops commit-triggered or explicit refreshProjects() calls while a read is in flight', async () => {
    const firstRead = Promise.withResolvers<Response>()
    const secondRead = Promise.withResolvers<Response>()
    let reads = 0
    let refreshProjects!: () => void

    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        reads += 1
        if (reads === 1) return firstRead.promise
        if (reads === 2) return secondRead.promise
        return Promise.resolve(makeProjectResponse({ currentSchemaRevisionId: REV_2, currentSchemaRevisionReviewed: false }))
      }),
    )

    render(
      <ProjectContextsProvider>
        <SummaryObserver onContext={(ctx) => { refreshProjects = ctx.refreshProjects }} />
      </ProjectContextsProvider>,
    )
    await waitFor(() => expect(reads).toBe(1))

    // Explicit refreshProjects() while read #1 is in flight is never dropped.
    act(() => {
      refreshProjects()
    })
    expect(reads).toBe(2)

    // Commit-triggered mutation while read #2 is in flight is also never dropped.
    act(() => {
      notifySchemaMutation({
        projectContextId: PROJECT_ID,
        kind: 'revision',
        extractionSchemaId: SCHEMA_ID,
        schemaRevisionId: REV_2,
        revision: makeRevision(),
      })
    })
    expect(reads).toBe(3)

    // Even if stale read #1 resolves late, it does not overwrite read #3's newer data.
    await act(async () => {
      firstRead.resolve(makeProjectResponse({ currentSchemaRevisionId: REV_1 }))
      secondRead.resolve(makeProjectResponse({ currentSchemaRevisionId: REV_1 }))
    })
    await waitFor(() =>
      expect(screen.getByTestId('summary')).toHaveTextContent(`${REV_2}|false|false`),
    )
  })

  it('synchronously updates summary on revision, created (with or without revision), stabilised, and deleted events', async () => {
    const gate = Promise.withResolvers<void>()
    let reads = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        reads += 1
        if (reads === 1) return makeProjectResponse()
        await gate.promise
        return makeProjectResponse({
          currentSchemaRevisionId: null,
          schemaStabilised: false,
          currentSchemaRevisionReviewed: false,
        })
      }),
    )

    render(
      <ProjectContextsProvider>
        <SummaryObserver />
      </ProjectContextsProvider>,
    )

    await waitFor(() =>
      expect(screen.getByTestId('summary')).toHaveTextContent(`${REV_1}|false|true`),
    )

    // 1. 'stabilised' for a DIFFERENT schemaRevisionId does not mark the summary stabilised, but still refreshes.
    act(() => {
      notifySchemaMutation({
        projectContextId: PROJECT_ID,
        kind: 'stabilised',
        schemaRevisionId: REV_2,
      })
    })
    expect(screen.getByTestId('summary')).toHaveTextContent(`${REV_1}|false|true`)
    expect(reads).toBe(2)

    // 2. 'stabilised' matching currentSchemaRevisionId synchronously sets schemaStabilised=true and refreshes.
    act(() => {
      notifySchemaMutation({
        projectContextId: PROJECT_ID,
        kind: 'stabilised',
        schemaRevisionId: REV_1,
      })
    })
    expect(screen.getByTestId('summary')).toHaveTextContent(`${REV_1}|true|true`)
    expect(reads).toBe(3)

    // 3. 'revision' with event.revision synchronously updates revisionId, stabilisedAt, and reviewed=false.
    act(() => {
      notifySchemaMutation({
        projectContextId: PROJECT_ID,
        kind: 'revision',
        extractionSchemaId: SCHEMA_ID,
        schemaRevisionId: REV_2,
        revision: makeRevision({ schemaRevisionId: REV_2, stabilisedAt: null }),
      })
    })
    expect(screen.getByTestId('summary')).toHaveTextContent(`${REV_2}|false|false`)
    expect(reads).toBe(4)

    // 4. 'created' omitting event.revision (e.g. suggestion apply) guards event.revision and still updates + refreshes.
    const REV_3 = '51000000-0000-4000-8004-000000000003'
    act(() => {
      notifySchemaMutation({
        projectContextId: PROJECT_ID,
        kind: 'created',
        extractionSchemaId: SCHEMA_ID,
        schemaRevisionId: REV_3,
      })
    })
    expect(screen.getByTestId('summary')).toHaveTextContent(`${REV_3}|false|false`)
    expect(reads).toBe(5)

    // 5. 'deleted' triggers refreshProjects() immediately.
    act(() => {
      notifySchemaMutation({
        projectContextId: PROJECT_ID,
        kind: 'deleted',
        extractionSchemaId: SCHEMA_ID,
      })
    })
    expect(reads).toBe(6)

    await act(async () => {
      gate.resolve()
    })
    await waitFor(() =>
      expect(screen.getByTestId('summary')).toHaveTextContent('null|false|false'),
    )
  })
})
