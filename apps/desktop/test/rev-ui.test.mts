import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import * as React from 'react'
import type { JobSummary, WorkspaceState } from '../src/workspace.ts'
import type { Page } from '../src/reviews.ts'

// tsx uses classic JSX when transpiling Studio primitives outside Vite's react-jsx pipeline.
;(globalThis as { React?: typeof React }).React = React

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(css|png|svg)$|\?url$/.test(url)) return { shortCircuit: true, format: 'module', source: 'export default ""' }
    if (url.endsWith('/ui/Pdf.tsx')) return { shortCircuit: true, format: 'module', source: 'export default function Pdf() { return null }' }
    return nextLoad(url, context)
  },
})

const { hasOpenJob } = await import('../ui/session.ts')
const { workflowActionsState } = await import('../ui/App.tsx')
const { pendingExtractSource } = await import('../ui/Project.tsx')
const { activeEdit, isHistoricalCut, keepLoadedPage, reduceEditor, revealProposalDisplayState, visibleProposedChange } = await import('../ui/Review.tsx')

const makeJob = (overrides: Partial<JobSummary> = {}): JobSummary => ({
  id: 'job-1',
  documentId: 'doc-1',
  state: 'complete',
  intent: 'RUN',
  version: 1,
  epoch: 1,
  unknown: 0,
  error: null,
  inputs: {
    projectId: 'proj-1',
    sourceRevisionId: 'src-1',
    schemaRevisionId: 'schema-1',
    sourceName: 'catalog.pdf',
    strategy: 'CATALOG',
    mode: 'single',
    target: {
      id: 'conn-1',
      provider: 'codex-cli',
      model: 'gpt-6.3-astra',
      baseUrl: 'codex://local',
      credential: 'none',
      contextTokens: 128000,
      maxTokens: 8192,
    },
  },
  ...overrides,
})

test('hasOpenJob and workflowActionsState share one non-terminal admission guard and allow single-doc runs before approval', () => {
  for (const state of ['queued', 'running', 'paused', 'failed', 'interrupted'] as const) {
    const open = [makeJob({ state, intent: state === 'paused' ? 'PAUSE' : 'RUN' })]
    assert.equal(hasOpenJob(open, 'src-1'), true, state)
    assert.equal(hasOpenJob(open, 'src-other'), false, state)

    const draft = workflowActionsState({
      schema: { id: 'schema-1', approved: false, definition: {} } as WorkspaceState['schemas'][number],
      sourceId: 'src-1',
      jobs: open,
    })
    assert.equal(draft.showRun, false, `draft blocked when ${state}`)

    const approved = workflowActionsState({
      schema: { id: 'schema-1', approved: true, definition: {} } as WorkspaceState['schemas'][number],
      sourceId: 'src-1',
      jobs: open,
    })
    assert.equal(approved.showRun, false, `approved blocked when ${state}`)
  }

  // Draft schema with no open job can run extraction directly (P1 single-doc extraction before approval).
  const draftReady = workflowActionsState({
    schema: { id: 'schema-1', approved: false, definition: {} } as WorkspaceState['schemas'][number],
    sourceId: 'src-1',
    jobs: [],
  })
  assert.equal(draftReady.showRun, true)
  assert.equal(draftReady.showRerun, false)

  // Completed job on same revision transitions to re-run.
  const draftRerun = workflowActionsState({
    schema: { id: 'schema-1', approved: false, definition: {} } as WorkspaceState['schemas'][number],
    sourceId: 'src-1',
    jobs: [makeJob({ state: 'complete' })],
  })
  assert.equal(draftRerun.showRun, false)
  assert.equal(draftRerun.showRerun, true)

  for (const state of ['complete', 'stopped'] as const) {
    const ended = [makeJob({ state, intent: state === 'stopped' ? 'STOP' : 'RUN' })]
    assert.equal(hasOpenJob(ended, 'src-1'), false, state)
  }
})

test('pendingExtractSource targets the first unextracted, stale-source, or stale-schema PDF', () => {
  const sources = [
    { id: 'src-1', documentId: 'doc-1', name: 'a.pdf' },
    { id: 'src-2', documentId: 'doc-2', name: 'b.pdf' },
  ] as WorkspaceState['sources']
  const schemas = [{ id: 'schema-2', approved: true, definition: {} }] as WorkspaceState['schemas']

  // doc-1 completed with current schema; doc-2 has no job yet -> picks src-2.
  const firstPending = pendingExtractSource({
    sources,
    schemas,
    jobs: [makeJob({ documentId: 'doc-1', state: 'complete', inputs: { ...makeJob().inputs, sourceRevisionId: 'src-1', schemaRevisionId: 'schema-2' } })],
  }, 'src-1')
  assert.equal(firstPending?.id, 'src-2')

  // doc-1 has only an older schema revision completed -> picks src-1.
  const staleSchema = pendingExtractSource({
    sources,
    schemas,
    jobs: [
      makeJob({ id: 'j1', documentId: 'doc-1', state: 'complete', inputs: { ...makeJob().inputs, sourceRevisionId: 'src-1', schemaRevisionId: 'schema-1' } }),
      makeJob({ id: 'j2', documentId: 'doc-2', state: 'complete', inputs: { ...makeJob().inputs, sourceRevisionId: 'src-2', schemaRevisionId: 'schema-2' } }),
    ],
  }, 'src-2')
  assert.equal(staleSchema?.id, 'src-1')

  // doc-1 blocked by a paused/failed job is skipped in favor of unblocked doc-2.
  const skipsBlocked = pendingExtractSource({
    sources,
    schemas,
    jobs: [
      makeJob({ id: 'j1', documentId: 'doc-1', state: 'paused', intent: 'PAUSE', inputs: { ...makeJob().inputs, sourceRevisionId: 'src-1', schemaRevisionId: 'schema-2' } }),
    ],
  }, 'src-1')
  assert.equal(skipsBlocked?.id, 'src-2')

  // When every source is up to date, falls back to activeDocumentId (by stable documentId or source revision id).
  const allDone = pendingExtractSource({
    sources,
    schemas,
    jobs: [
      makeJob({ id: 'j1', documentId: 'doc-1', state: 'complete', inputs: { ...makeJob().inputs, sourceRevisionId: 'src-1', schemaRevisionId: 'schema-2' } }),
      makeJob({ id: 'j2', documentId: 'doc-2', state: 'complete', inputs: { ...makeJob().inputs, sourceRevisionId: 'src-2', schemaRevisionId: 'schema-2' } }),
    ],
  }, 'doc-2')
  assert.equal(allDone?.id, 'src-2')

  // When every source (including activeDocumentId) has an open job, returns undefined.
  const allBlocked = pendingExtractSource({
    sources,
    schemas,
    jobs: [
      makeJob({ id: 'j1', documentId: 'doc-1', state: 'paused', intent: 'PAUSE', inputs: { ...makeJob().inputs, sourceRevisionId: 'src-1', schemaRevisionId: 'schema-2' } }),
      makeJob({ id: 'j2', documentId: 'doc-2', state: 'failed', intent: 'RUN', inputs: { ...makeJob().inputs, sourceRevisionId: 'src-2', schemaRevisionId: 'schema-2' } }),
    ],
  }, 'src-2')
  assert.equal(allBlocked, undefined)
})

test('Review cell editor state is scoped to the active key and never bleeds across selection changes', () => {
  let state = reduceEditor(undefined, { key: 'val-1#["year"]', open: true })
  assert.equal(activeEdit(state, 'val-1#["year"]'), true)
  assert.equal(activeEdit(state, 'val-2#["year"]'), false)

  // Typing preserves the draft across remounts or failed saves on the same cell.
  state = reduceEditor(state, { key: 'val-1#["year"]', draft: '1892' })
  assert.equal(state?.draft, '1892')
  state = reduceEditor(state, { key: 'val-1#["year"]', open: true })
  assert.equal(state?.draft, '1892')

  // Programmatic selection change to another key immediately hides the stale draft.
  assert.equal(activeEdit(state, 'val-1#["id"]'), false)
  state = reduceEditor(state, { key: 'val-1#["id"]', open: true })
  assert.equal(state?.draft, undefined)

  // Closing clears editor state completely.
  state = reduceEditor(state, { key: 'val-1#["id"]', open: false })
  assert.equal(state, undefined)
})

test('keepLoadedPage retains the current results page during version polling and transient poll errors', () => {
  const query = {}
  const v1 = { version: 1, revision: 0, values: [], remaining: 1, finalized: false } as Page
  const v2 = { version: 2, revision: 0, values: [], remaining: 0, finalized: false } as Page

  const initial = keepLoadedPage(undefined, 'job-1', query, v1)
  assert.equal(initial?.page, v1)
  assert.equal(initial?.failed, false)

  // Transient poll failure for same job & query preserves the mounted page AND flags failed refresh for Retry.
  const afterError = keepLoadedPage(initial, 'job-1', query, undefined)
  assert.equal(afterError?.page, v1)
  assert.equal(afterError?.failed, true)

  // New version replaces page cleanly and clears the failed flag.
  const updated = keepLoadedPage(afterError, 'job-1', query, v2)
  assert.equal(updated?.page, v2)
  assert.equal(updated?.failed, false)

  // Switching to a different query or job clears stale page on failure.
  const otherQuery = { version: 1 }
  const switched = keepLoadedPage(updated, 'job-1', otherQuery, undefined)
  assert.equal(switched?.page, undefined)
  assert.equal(switched?.failed, true)
  assert.equal(switched?.query, otherQuery)
})

test('Review historical cut detection hides live proposed chat correction overlays on read-only snapshots', () => {
  assert.equal(isHistoricalCut({}), false)
  assert.equal(isHistoricalCut({ version: 1 }), true)
  assert.equal(isHistoricalCut({ version: 2, revision: 1 }), true)
  assert.equal(isHistoricalCut({ revision: 0 }), true)

  const change = {
    valueId: 'v1',
    label: 'Record 1 · title',
    action: 'EDITED' as const,
    current: 'Old',
    value: 'New',
    expectedRevision: 0,
    reason: 'fix typo',
  }
  const proposed = {
    key: 1,
    extractionId: 'job-1',
    changes: new Map([['v1', change]]),
  }

  // Live latest snapshot shows the proposed change overlay.
  assert.deepEqual(
    visibleProposedChange(proposed, { jobId: 'job-1', pageVersion: 2, jobVersion: 2, history: false }, 'v1'),
    change,
  )
  // Opening an earlier checkpoint or decision revision read-only MUST suppress live overlays.
  assert.equal(
    visibleProposedChange(proposed, { jobId: 'job-1', pageVersion: 2, jobVersion: 2, history: true }, 'v1'),
    null,
  )
  assert.equal(
    visibleProposedChange(proposed, { jobId: 'job-1', pageVersion: 1, jobVersion: 2, history: false }, 'v1'),
    null,
  )
  // Proposals for a different extraction never overlay this job.
  assert.equal(
    visibleProposedChange(proposed, { jobId: 'job-2', pageVersion: 2, jobVersion: 2, history: false }, 'v1'),
    null,
  )
})

test('MEDIUM #14: revealProposalDisplayState exits focus mode, clears filters, and expands collapsed records with proposed changes (ADR 0035)', () => {
  const change = {
    valueId: 'v-r2',
    label: 'Record 2 · year',
    action: 'EDITED' as const,
    current: 1840,
    value: 1854,
    expectedRevision: 0,
    reason: 'typo',
  }
  const proposed = {
    key: 7,
    extractionId: 'job-1',
    changes: new Map([['v-r2', change]]),
  }
  const records = [
    { key: 'rec-1', rows: [{ key: 'v-r1' }] },
    { key: 'rec-2', rows: [{ key: 'v-r2' }] },
    { key: 'rec-3', rows: [{ key: 'v-r3' }] },
  ]
  const closed = new Set(['rec-1', 'rec-2', 'rec-3'])

  // First arrival on live snapshot: exits focus mode, resets filter to 'all', expands rec-2 while leaving unrelated rec-1/rec-3 collapsed.
  const revealed = revealProposalDisplayState({
    proposed,
    revealedProposalKey: null,
    jobId: 'job-1',
    pageVersion: 2,
    jobVersion: 2,
    history: false,
    records,
    closed,
  })
  assert.equal(revealed.shouldReveal, true)
  assert.equal(revealed.nextRevealedKey, 7)
  assert.equal(revealed.nextFocus, false)
  assert.equal(revealed.nextFilter, 'all')
  assert.deepEqual([...(revealed.nextClosed ?? [])].sort(), ['rec-1', 'rec-3'])

  // Same proposal key does not re-trigger once revealed (researcher can re-filter or re-enter focus freely).
  const alreadyRevealed = revealProposalDisplayState({
    proposed,
    revealedProposalKey: 7,
    jobId: 'job-1',
    pageVersion: 2,
    jobVersion: 2,
    history: false,
    records,
    closed,
  })
  assert.equal(alreadyRevealed.shouldReveal, false)

  // Historical read-only cut NEVER reveals live proposed changes.
  const historical = revealProposalDisplayState({
    proposed,
    revealedProposalKey: null,
    jobId: 'job-1',
    pageVersion: 2,
    jobVersion: 2,
    history: true,
    records,
    closed,
  })
  assert.equal(historical.shouldReveal, false)
})
