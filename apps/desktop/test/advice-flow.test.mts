import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import * as React from 'react'
import type { Target } from '../src/connections.ts'
import type { JobSummary, WorkspaceState } from '../src/workspace.ts'

// tsx uses classic JSX when transpiling Studio primitives outside Vite's react-jsx pipeline.
;(globalThis as { React?: typeof React }).React = React

// Stub browser-only PDF.js and static asset imports pulled in transitively by App.tsx / Advice.tsx in Node.
registerHooks({
  load(url, context, nextLoad) {
    if (/\.(css|png|svg)$|\?url$/.test(url)) return { shortCircuit: true, format: 'module', source: 'export default ""' }
    if (url.endsWith('/ui/Pdf.tsx')) return { shortCircuit: true, format: 'module', source: 'export default function Pdf() { return null }' }
    return nextLoad(url, context)
  },
})

const { adviceTargetChanged, effectiveScope, stageAskRequest } = await import('../ui/Advice.tsx')
const { workflowActionsState } = await import('../ui/App.tsx')

const makeTarget = (overrides: Partial<Target> = {}): Target => ({
  id: 'conn-chat',
  provider: 'openai-compatible',
  model: 'Qwen-chat',
  baseUrl: 'http://127.0.0.1:38365/v1',
  credential: 'none',
  contextTokens: 32000,
  maxTokens: 4096,
  ...overrides,
})

const makeSchema = (overrides: Partial<WorkspaceState['schemas'][number]> = {}): WorkspaceState['schemas'][number] => ({
  id: 'schema-1',
  ordinal: 1,
  approved: false,
  definition: { recordScope: 'records', recordDescription: 'Entries', schemaNodes: [] },
  ...overrides,
})

const makeJob = (overrides: Partial<JobSummary> & { inputs?: Partial<JobSummary['inputs']> } = {}): JobSummary => {
  const { inputs, ...rest } = overrides
  return {
    id: 'job-1',
    documentId: 'doc-1',
    state: 'complete',
    intent: 'RUN',
    version: 1,
    unknown: 0,
    ...rest,
    inputs: {
      sourceRevisionId: 'src-v1',
      sourceName: 'catalog.pdf',
      schemaRevisionId: 'schema-1',
      strategy: 'CATALOG',
      mode: 'sample',
      target: makeTarget(),
      ...inputs,
    },
  } as JobSummary
}

test('effectiveScope derives from newly created template and yields to explicit user choice', () => {
  assert.equal(effectiveScope(undefined, null), null)
  assert.equal(effectiveScope(undefined, undefined), null)
  // Creating a template while chat is mounted updates scope automatically without extra state.
  assert.equal(effectiveScope(undefined, 'records'), 'records')
  assert.equal(effectiveScope(undefined, 'document'), 'document')
  // Once the researcher picks a scope in chat, their choice takes precedence.
  assert.equal(effectiveScope('document', 'records'), 'document')
  assert.equal(effectiveScope('records', null), 'records')
})

test('workflowActionsState ignores trial samples after approval and tracks runs per source revision', () => {
  // No template yet -> only Create template.
  assert.deepEqual(
    { ...workflowActionsState({ schema: undefined, sourceId: 'src-v1', jobs: [] }), hasTrial: undefined },
    { hasTrial: undefined, showCreate: true, showTry: false, showRun: false, showRerun: false },
  )

  const draft = makeSchema({ approved: false })
  const trialOnV1 = makeJob({ id: 'job-trial', state: 'complete', version: 1, inputs: { sourceRevisionId: 'src-v1', mode: 'sample' } })

  // Draft with no trial -> Try template.
  const noTrial = workflowActionsState({ schema: draft, sourceId: 'src-v1', jobs: [] })
  assert.equal(noTrial.showTry, true)
  assert.equal(noTrial.showRun, false)
  assert.equal(noTrial.showRerun, false)

  // Draft with completed trial on src-v1 -> hides Try on src-v1, but offers Try on reprocessed src-v2.
  assert.equal(workflowActionsState({ schema: draft, sourceId: 'src-v1', jobs: [trialOnV1] }).showTry, false)
  assert.equal(workflowActionsState({ schema: draft, sourceId: 'src-v2', jobs: [trialOnV1] }).showTry, true)
  assert.equal(workflowActionsState({ schema: draft, sourceId: 'src-v2', jobs: [trialOnV1] }).hasTrial(draft.id), true)

  // Approved template with ONLY a completed sample trial -> primary Run extraction (NOT compact Re-run).
  const approved = makeSchema({ approved: true })
  const afterApproval = workflowActionsState({ schema: approved, sourceId: 'src-v1', jobs: [trialOnV1] })
  assert.equal(afterApproval.showCreate, false)
  assert.equal(afterApproval.showTry, false)
  assert.equal(afterApproval.showRun, true)
  assert.equal(afterApproval.showRerun, false)

  // Approved template with a completed full run on src-v1 -> Re-run on src-v1, primary Run on reprocessed src-v2.
  const singleOnV1 = makeJob({ id: 'job-single', state: 'complete', version: 1, inputs: { sourceRevisionId: 'src-v1', mode: 'single' } })
  const onV1 = workflowActionsState({ schema: approved, sourceId: 'src-v1', jobs: [trialOnV1, singleOnV1] })
  assert.equal(onV1.showRun, false)
  assert.equal(onV1.showRerun, true)

  const onV2 = workflowActionsState({ schema: approved, sourceId: 'src-v2', jobs: [trialOnV1, singleOnV1] })
  assert.equal(onV2.showRun, true)
  assert.equal(onV2.showRerun, false)

  // Active running or queued job on current source revision suppresses Run and Re-run.
  for (const state of ['running', 'queued'] as const) {
    const activeJob = makeJob({ id: 'job-active', state, inputs: { sourceRevisionId: 'src-v1', mode: 'single' } })
    const busyState = workflowActionsState({ schema: approved, sourceId: 'src-v1', jobs: [singleOnV1, activeJob] })
    assert.equal(busyState.showRun, false)
    assert.equal(busyState.showRerun, false)
  }
})

test('stageAskRequest enforces scope/readiness/target and produces strict authorized-only 5-key payload', () => {
  const target = makeTarget()
  assert.equal(stageAskRequest({ projectId: 'p1', role: 'chat', scope: null, question: 'Hi', ready: true, target }), undefined)
  assert.equal(stageAskRequest({ projectId: 'p1', role: 'chat', scope: 'records', question: 'Hi', ready: false, target }), undefined)
  assert.equal(stageAskRequest({ projectId: 'p1', role: 'chat', scope: 'records', question: 'Hi', ready: true, target: undefined }), undefined)

  const staged = stageAskRequest({ projectId: 'p1', role: 'schema', scope: 'records', question: 'Suggest fields', ready: true, target })
  assert.ok(staged)
  assert.deepEqual(Object.keys(staged).sort(), ['projectId', 'question', 'role', 'scope', 'target'])
  assert.notEqual(staged.target, target)
  assert.deepEqual(staged.target, target)
})

test('adviceTargetChanged detects any mid-preview role reassignment or session expiry', () => {
  const original = makeTarget()
  assert.equal(adviceTargetChanged({ ...original }, original), false)
  assert.equal(adviceTargetChanged(undefined, original), true)
  assert.equal(adviceTargetChanged(makeTarget({ id: 'conn-chat-2', model: 'Qwen-chat-alt' }), original), true)
  assert.equal(adviceTargetChanged(makeTarget({ credential: 'session' }), original), true)
})
