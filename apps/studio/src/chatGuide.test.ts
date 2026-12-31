import { describe, expect, it } from 'vitest'
import { confirmedOption, correctionStep, extractStep, nextStep, offerText, RERUN_LABEL, type GuideInput, type ProjectGuideInput } from './chatGuide'
import { exportableResults } from './projectContexts/projectExport'
import type { BatchExtraction } from '../shared/batchExtraction.contract'
import type { ProjectContextActivitySummary } from './projectContexts/transport'
import { guidedWorkflow } from './projectContexts/guidedWorkflow'

const base: GuideInput = {
  view: 'editing',
  generationError: null,
  readOnly: false,
  canGenerate: true,
  asking: false,
  instructionCount: 0,
  sourceDocumentName: 'letters.pdf',
  proposal: null,
  recordScope: 'records',
  revision: { id: 'revision-2', number: 2, fieldCount: 6 },
  run: { unavailableReason: null, available: true },
  control: { busy: false, continueBlocked: null, continueDescription: 'Continue with its saved inputs.', pauseDescription: 'Pause.' },
  latest: null,
  resultsShown: false,
  dismissed: new Set(),
}
const latest = (status: NonNullable<GuideInput['latest']>['status'], schemaRevisionId = 'revision-2') =>
  ({ extractionId: 'extraction-1', schemaRevisionId, status, progress: 'Reading records · 3 of 14', toCheck: 2 })
const actions = (input: Partial<GuideInput>) => nextStep({ ...base, ...input })?.options.map(({ action }) => action)

describe('nextStep', () => {
  it('asks Article or Catalog before the first template, then offers Generate template for it, counting the kept instructions', () => {
    const scope = nextStep({ ...base, view: 'empty', recordScope: null })
    expect(scope).toMatchObject({ key: 'scope:first', title: 'One record or many?' })
    expect(scope?.options.map(({ action }) => action)).toEqual(['scope:records', 'scope:document'])
    const step = nextStep({ ...base, view: 'empty', recordScope: 'records', instructionCount: 2 })
    expect(step?.options[0]).toMatchObject({ action: 'generate', label: 'Generate template (2 instructions)', tone: 'positive' })
    expect(step?.detail?.[0]).toEqual(['Records', 'Many per document'])
    expect(step?.options.map(({ action, label }) => [action, label])).toEqual([
      ['generate', 'Generate template (2 instructions)'], ['scope:document', 'Switch to one record per document'], ['dismiss', 'Tell me what to focus on, or ask about the document…']])
    // A host with no Article/Catalog choice goes straight to generating.
    expect(nextStep({ ...base, view: 'empty', recordScope: undefined })?.options[0]?.action).toBe('generate')
  })

  it('holds Generate while a question is answered, and shows a failed generation\'s error', () => {
    expect(nextStep({ ...base, view: 'empty', asking: true })?.options[0]?.disabled).toBe(true)
    expect(nextStep({ ...base, view: 'failed', generationError: 'The model refused.' })?.error).toBe('The model refused.')
    expect(nextStep({ ...base, view: 'empty', canGenerate: false })).toBeNull()
  })

  it('follows a generation with its Stop', () => {
    expect(nextStep({ ...base, view: 'generating' })).toMatchObject({ busy: true, options: [{ action: 'stop-generation' }] })
  })

  it('reviews a proposal before anything else, with its counts and unresolved reasons', () => {
    const step = nextStep({ ...base, recordScope: null, proposal: { added: 2, removed: 1, modified: 0, unresolved: ['“date” already exists.'], canApply: false } })
    expect(step?.detail).toEqual([['Changes', '+2 added · −1 removed']])
    expect(step?.notice).toBe('“date” already exists.')
    expect(step?.options.map(({ action, disabled }) => [action, !!disabled])).toEqual([['apply', true], ['review-schema', false], ['discard', false]])
  })

  it('offers to apply and extract again in one choice for a template change a request to change results needs', () => {
    const proposal = { added: 1, removed: 0, modified: 0, unresolved: [], canApply: true, reruns: true }
    const step = nextStep({ ...base, latest: latest('COMPLETED'), proposal })
    expect(step?.question).toBe('Apply these changes and extract again?')
    expect(step?.options.map(({ action, tone, disabled }) => [action, tone, !!disabled])).toEqual([
      ['apply-run', 'positive', false], ['apply', 'secondary', false], ['review-schema', 'secondary', false], ['discard', 'danger', false]])
    // A "yes" beside it applies and runs.
    expect(confirmedOption({ ...base, latest: latest('COMPLETED'), proposal }, step!)?.option.action).toBe('apply-run')
    // While no run can start, applying alone leads, and the run says why it waits.
    const waiting = nextStep({ ...base, proposal, run: { unavailableReason: 'The document is still being indexed', available: false } })
    expect(waiting?.options.slice(0, 2).map(({ action, tone, disabled, description }) => [action, tone, !!disabled, description])).toEqual([
      ['apply-run', 'secondary', true, 'The document is still being indexed'], ['apply', 'positive', false, undefined]])
    // Any other proposal, or a host with no run, offers Apply alone.
    expect(actions({ proposal: { ...proposal, reruns: false } })?.[0]).toBe('apply')
    expect(actions({ proposal, run: null })?.[0]).toBe('apply')
  })

  it('stops at Template ready after a generation, before the Record Scope or a run', () => {
    const step = nextStep({ ...base, templateReady: true, recordScope: null })
    expect(step).toMatchObject({ title: 'Template ready', question: 'Look at the template before going on?', detail: [['Template', '6 fields']] })
    expect(step?.options.map(({ action, tone }) => [action, tone])).toEqual([['review-schema', 'positive'], ['continue', 'secondary'], ['dismiss', 'dismiss']])
    expect(nextStep({ ...base, templateReady: true })?.detail).toEqual([['Template', '6 fields'], ['Records', 'Many per document']])
    // A finished run on the same template waits too: the generation is looked at first.
    expect(nextStep({ ...base, templateReady: true, latest: latest('COMPLETED') })?.title).toBe('Template ready')
  })

  it('leads Template ready with Continue once the template is in view, and keeps a proposal first', () => {
    expect(actions({ templateReady: true, templateShown: true })).toEqual(['continue', 'dismiss'])
    expect(nextStep({ ...base, templateReady: true, templateShown: true })?.options[0]?.tone).toBe('positive')
    expect(nextStep({ ...base, templateReady: true, proposal: { added: 1, removed: 0, modified: 0, unresolved: [], canApply: true } })?.key).toBe('proposal')
  })

  it('stops at Results ready after a completed run, before the project or the next run', () => {
    const step = nextStep({ ...base, resultsReady: true, latest: latest('COMPLETED') })
    expect(step).toMatchObject({ key: 'results-ready:extraction-1', title: 'Results ready', question: 'Look at the results? 2 values to check.',
      detail: [['Result', 'Reading records · 3 of 14']] })
    expect(step?.options.map(({ action, tone }) => [action, tone])).toEqual([['review', 'positive'], ['continue', 'secondary'], ['dismiss', 'dismiss']])
    // In view, Continue leads; a run not completed, or one not just seen to complete, has no such step.
    expect(actions({ resultsReady: true, latest: latest('COMPLETED'), resultsShown: true })).toEqual(['continue', 'dismiss'])
    expect(nextStep({ ...base, resultsReady: true, latest: latest('RUNNING') })?.title).not.toBe('Results ready')
    expect(nextStep({ ...base, latest: latest('COMPLETED') })?.title).not.toBe('Results ready')

    // Re-runs offer Compare with previous run beside Open Results; first runs do not.
    const rerunStep = nextStep({
      ...base,
      resultsReady: true,
      latest: { ...latest('COMPLETED'), previousExtractionId: 'extraction-0' },
    })
    expect(rerunStep?.options.map(({ action, label, tone }) => [action, label, tone])).toEqual([
      ['review', 'Open Results', 'positive'],
      ['compare', 'Compare with previous run', 'secondary'],
      ['continue', 'Continue', 'secondary'],
      ['dismiss', expect.any(String), 'dismiss'],
    ])
    const sameIdStep = nextStep({
      ...base,
      resultsReady: true,
      latest: { ...latest('COMPLETED'), previousExtractionId: 'extraction-1' },
    })
    expect(sameIdStep?.options.some((o) => o.action === 'compare')).toBe(false)
  })

  it('asks for the Record Scope before a run', () => {
    expect(actions({ recordScope: null })).toEqual(['scope:records', 'scope:document', 'review-schema'])
  })

  it('opens the template from the steps after its generation, unless it is in view', () => {
    expect(nextStep({ ...base, recordScope: null })?.detail).toEqual([['Template', '6 fields']])
    expect(nextStep(base)?.options).toContainEqual(expect.objectContaining({ action: 'review-schema', label: 'View template' }))
    expect(actions({ recordScope: null, templateShown: true })).toEqual(['scope:records', 'scope:document'])
    expect(actions({ templateShown: true })).toEqual(['run', 'dismiss'])
  })

  it('offers the run, and says why it cannot start', () => {
    expect(nextStep(base)).toMatchObject({ key: 'run:first', title: 'Run extraction',
      options: [{ action: 'run', label: 'Run extraction', disabled: false }, { action: 'review-schema' }, { action: 'dismiss' }] })
    const blocked = nextStep({ ...base, run: { unavailableReason: 'The document is still being indexed', available: false } })
    expect(blocked?.notice).toBe('The document is still being indexed')
    expect(blocked?.options[0]?.disabled).toBe(true)
    expect(nextStep({ ...base, run: null })).toBeNull()
  })

  it('follows a running Extraction with its own controls, the chat being their only place', () => {
    expect(nextStep({ ...base, latest: latest('RUNNING') })).toMatchObject({ busy: true, notice: 'Reading records · 3 of 14',
      options: [{ action: 'pause', label: 'Pause extraction', description: 'Pause.' }, { action: 'stop', label: 'Stop' }] })
    expect(actions({ latest: latest('PAUSED') })).toEqual(['resume', 'stop'])
    expect(actions({ latest: latest('FAILED') })).toEqual(['retry', 'stop'])
    // Pausing waits for the call under way: Stop still ends the extraction.
    expect(nextStep({ ...base, latest: latest('PAUSING') })).toMatchObject({ notice: 'Pausing…', options: [{ action: 'stop', tone: 'danger' }] })
    expect(nextStep({ ...base, latest: latest('STOPPING') })).toMatchObject({ notice: 'Stopping…', options: [] })
    expect(nextStep({ ...base, latest: latest('RUNNING'), control: null })?.key).toBe('run:extraction-1')
  })

  it('leads a halted Extraction on an earlier template with a run of the current one, ahead of Retry or Resume', () => {
    const failed = nextStep({ ...base, latest: latest('FAILED', 'revision-1') })
    expect(failed?.question).toBe('It ran with an earlier template. Retry keeps that one. Run the current template instead? Sending new requests may incur additional charges.')
    expect(failed?.options.map(({ action, tone }) => [action, tone])).toEqual([['restart', 'positive'], ['retry', 'secondary'], ['stop', 'danger']])
    expect(failed?.options[0]).toMatchObject({ label: 'Run again with the current template',
      description: 'Runs template revision 2. This extraction stops only if the new one starts. Saved values and decisions stay.' })
    expect(actions({ latest: latest('PAUSED', 'revision-1') })).toEqual(['restart', 'resume', 'stop'])
    // The same template under another revision, or no way to run here, keeps Retry first.
    expect(actions({ latest: { ...latest('FAILED', 'revision-1'), sameTemplate: true } })).toEqual(['retry', 'stop'])
    expect(actions({ latest: latest('FAILED', 'revision-1'), run: null })).toEqual(['retry', 'stop'])
  })

  it('does not confirm a restart after a new pause or an input change in another tab', () => {
    const paused = (controlVersion: number, selectionId: string) => ({
      ...base, latest: { ...latest('PAUSED', 'revision-1'), target: { controlVersion, selectionId } },
    })
    const offer = nextStep(paused(1, 'saved'))!
    expect(confirmedOption(paused(1, 'saved'), offer)?.option.action).toBe('restart')
    expect(confirmedOption(paused(3, 'saved'), offer)).toBeNull()
    expect(confirmedOption(paused(1, 'adopted'), offer)).toBeNull()
  })

  it('holds Resume and Retry while pending inputs wait, saying why, and every command while one is under way', () => {
    const control = { ...base.control!, continueBlocked: 'Apply or discard the pending inputs before continuing.' }
    const step = nextStep({ ...base, latest: latest('PAUSED'), control })
    expect(step?.error).toBe('Apply or discard the pending inputs before continuing.')
    expect(step?.options.map(({ action, disabled }) => [action, !!disabled])).toEqual([['resume', true], ['stop', false]])
    expect(nextStep({ ...base, latest: latest('RUNNING'), control: { ...base.control!, busy: true } })?.options.every(({ disabled }) => disabled)).toBe(true)
  })

  it('keeps a finished run in view: Results while values wait, and a new run of the same revision', () => {
    expect(nextStep({ ...base, latest: latest('COMPLETED') })).toMatchObject({ question: 'Review the 2 values to check?',
      options: [{ action: 'review', tone: 'positive' }, { action: 'run', label: 'Re-run extraction', tone: 'secondary' }] })
    expect(actions({ latest: latest('COMPLETED'), resultsShown: true })).toEqual(['run'])
    expect(nextStep({ ...base, latest: { ...latest('COMPLETED'), toCheck: 0 } })).toMatchObject({ question: undefined,
      options: [{ action: 'review', tone: 'secondary' }, { action: 'run' }] })
  })

  it('offers a run again once the template changed since the last one', () => {
    expect(nextStep({ ...base, latest: latest('COMPLETED', 'revision-1') })).toMatchObject({ key: 'run:extraction-1', title: 'Run extraction again' })
    expect(nextStep({ ...base, latest: latest('STOPPED') })?.title).toBe('Run extraction again')
  })

  it('offers Stop while the template is generated again, the saved one staying in view', () => {
    expect(nextStep({ ...base, generating: true })).toMatchObject({ title: 'Template Suggestion', busy: true,
      options: [{ action: 'stop-generation', label: 'Stop generating', tone: 'danger', disabled: false }] })
    expect(nextStep({ ...base, view: 'generating', generating: true })?.options).toEqual([expect.objectContaining({ action: 'stop-generation', disabled: false })])
    // Once commit starts (committingGeneration: true), Stop generating is disabled (Round 9 MEDIUM #3 & #4).
    expect(nextStep({ ...base, generating: true, committingGeneration: true })?.options).toEqual([
      expect.objectContaining({ action: 'stop-generation', disabled: true }),
    ])
    expect(nextStep({ ...base, view: 'generating', generating: true, committingGeneration: true })?.options).toEqual([
      expect.objectContaining({ action: 'stop-generation', disabled: true }),
    ])
  })

  it('says the template changed only once the last run\'s revision is compared and found to define another one', () => {
    const question = (status: Parameters<typeof latest>[0], schemaRevisionId: string, sameTemplate?: boolean | null) =>
      nextStep({ ...base, latest: { ...latest(status, schemaRevisionId), sameTemplate } })?.question
    expect(question('COMPLETED', 'revision-1', false)).toBe('The template changed since the last run. Run the extraction again?')
    // Not compared yet, or not readable: another revision, nothing more.
    expect(question('COMPLETED', 'revision-1', null)).toBe('The last run used another template revision. Run the extraction again?')
    expect(question('COMPLETED', 'revision-1')).toBe('The last run used another template revision. Run the extraction again?')
    // A stopped run of the current template asks to run again for that reason alone.
    expect(question('STOPPED', 'revision-2')).toBe('The last extraction was stopped. Run it again?')
    expect(question('STOPPED', 'revision-1', true)).toBe('The last extraction was stopped. Run it again?')
    expect(question('STOPPED', 'revision-1', false)).toBe('The last extraction was stopped, and the template changed since. Run it again?')
    expect(question('STOPPED', 'revision-1', null)).toBe('The last extraction was stopped, and it used another template revision. Run it again?')
  })

  it('leads with View template once the template is another than the last run\'s, and with the run otherwise', () => {
    const options = (input: Partial<GuideInput>) => nextStep({ ...base, ...input })?.options.map(({ action, tone }) => [action, tone])
    for (const sameTemplate of [false, null])
      expect(options({ latest: { ...latest('COMPLETED', 'revision-1'), sameTemplate } }))
        .toEqual([['review-schema', 'positive'], ['run', 'secondary'], ['dismiss', 'dismiss']])
    // Already in view: nothing to open, the run leads.
    expect(options({ latest: { ...latest('COMPLETED', 'revision-1'), sameTemplate: false }, templateShown: true }))
      .toEqual([['run', 'positive'], ['dismiss', 'dismiss']])
    // A stopped run of the same template, or the first run: the run leads, the template after it.
    expect(options({ latest: latest('STOPPED') })).toEqual([['run', 'positive'], ['review-schema', 'secondary'], ['dismiss', 'dismiss']])
    expect(options({ latest: null })).toEqual([['run', 'positive'], ['review-schema', 'secondary'], ['dismiss', 'dismiss']])
  })

  it('reads a finished run of another revision defining the same template as finished on it', () => {
    expect(nextStep({ ...base, latest: { ...latest('COMPLETED', 'revision-1'), sameTemplate: true } }))
      .toMatchObject({ key: 'finished:extraction-1', title: 'Extraction finished' })
  })

  it('keeps a dismissed step away until its key changes', () => {
    expect(nextStep({ ...base, dismissed: new Set(['run:first']) })).toBeNull()
    expect(nextStep({ ...base, view: 'empty', instructionCount: 1, dismissed: new Set(['generate:0']) })?.key).toBe('generate:1')
  })

  it('offers no template step in a read-only view, leaving runs and the latest run\'s controls to the host', () => {
    expect(nextStep({ ...base, readOnly: true, view: 'empty' })).toBeNull()
    expect(nextStep({ ...base, readOnly: true, proposal: { added: 1, removed: 0, modified: 0, unresolved: [], canApply: true } })?.key).toBe('run:first')
    expect(nextStep({ ...base, readOnly: true, recordScope: null })?.key).toBe('run:first')
    expect(actions({ readOnly: true, latest: latest('PAUSED') })).toEqual(['resume', 'stop'])
  })
})

describe('nextStep in a project', () => {
  const summary = (overrides: Partial<ProjectContextActivitySummary> = {}): ProjectContextActivitySummary => ({
    phase: 'pilot', extractionCount: 0, extractedSourceDocumentCount: 0, reviewedSourceDocumentCount: 0, staleSourceDocumentCount: 0,
    pendingExtractionSourceDocumentCount: 4, currentSchemaRevisionId: 'revision-2', schemaStabilised: false,
    currentSchemaRevisionReviewed: false, lastActivityAt: '2026-11-01T00:00:00.000Z', runningBatch: null, ...overrides,
  })
  const documents = ['a', 'b', 'c', 'd'].map((id) => ({ id, name: `${id}.pdf` }))
  const member = (sourceDocumentId: string, reviewed = false, missingCount = 0) => ({ extractionId: `extraction-${sourceDocumentId}`, sourceDocumentId,
    sourceRepresentationRevisionId: `source-${sourceDocumentId}`, executionStatus: 'COMPLETED' as const, completed: true, reviewable: true, missingCount,
    currentReview: reviewed ? { snapshotVersion: 1, feedbackVersion: 0, createdAt: '2026-11-01T00:00:00.000Z', schemaRevisionId: 'revision-2' } : null })
  const batch = (members: BatchExtraction['members'], schemaRevisionId = 'revision-2', trial = true): BatchExtraction => ({
    batchExtractionId: `batch-${schemaRevisionId}`, projectContextId: 'project', schemaRevisionId, extractionSchemaId: 'schema',
    extractionSchemaName: 'Letters', schemaRevisionNumber: 2, strategy: 'CATALOG', executionStatus: 'COMPLETED', createdAt: '2026-11-01T00:00:00.000Z', trial, members })
  const project = (overrides: Partial<ProjectGuideInput> = {}): ProjectGuideInput => ({
    summary: summary(), documents, currentDocumentId: 'b', batches: [], latest: null, roundId: null, busy: false, error: null, ...overrides })
  const step = (overrides: Partial<ProjectGuideInput> = {}, input: Partial<GuideInput> = {}) => nextStep({ ...base, project: project(overrides), ...input })

  it('pins Stop to the visible batch and leaves other templates and overlapping rounds alone', () => {
    const running = { ...member('b'), executionStatus: 'RUNNING' as const, completed: false }
    const a = batch([running])
    const b = { ...a, batchExtractionId: 'other', extractionSchemaId: 'other-schema', createdAt: '2026-11-03T00:00:00.000Z' }
    const again = { ...a, batchExtractionId: 'again', createdAt: '2026-11-02T00:00:00.000Z' }
    const guide = { summary: summary({ runningBatch: { completedMemberCount: 0, memberCount: 1 } }),
      extractionSchemaId: 'schema', batches: [b, { ...again, createdAt: '2026-10-30T00:00:00.000Z' }, a] }
    expect(step(guide)?.options[0]?.batchExtractionId).toBe('again')
    expect(step({ ...guide, runningBatchId: a.batchExtractionId })?.options[0]?.batchExtractionId).toBe(a.batchExtractionId)
    expect(step({ ...guide, roundId: a.batchExtractionId })?.options[0]?.batchExtractionId).toBe(a.batchExtractionId)
    expect(step({ ...guide, roundId: 'missing' })?.options).toEqual([])
    expect(step({ ...guide, batches: [b] })?.options).toEqual([])
  })

  it('shows the progress and pause of the pinned round while another one runs', () => {
    const paused = batch([member('a'), { ...member('b'), executionStatus: 'PAUSED', completed: false },
      { ...member('c'), executionStatus: 'FAILED', completed: false }, { ...member('d'), executionStatus: 'STOPPED', completed: false }])
    const current = { ...batch([{ ...member('d'), executionStatus: 'RUNNING', completed: false }]), batchExtractionId: 'current' }
    const active = { summary: summary({ runningBatch: { completedMemberCount: 0, memberCount: 1 } }),
      runningBatchId: current.batchExtractionId, batches: [paused, current] }
    expect(step({ ...active, roundId: paused.batchExtractionId })).toMatchObject({
      notice: 'Extraction paused · 3/4', options: [{ action: 'stop-batch', batchExtractionId: paused.batchExtractionId }],
    })
    expect(step({ ...active, runningBatchId: undefined })?.options[0]?.batchExtractionId).toBe('current')
    expect(step({ ...active, runningBatchId: undefined, batches: [paused] })?.options[0]?.batchExtractionId).toBe(paused.batchExtractionId)
    expect(step(active)).toMatchObject({
      notice: 'Extraction running · 0/1', options: [{ action: 'stop-batch', batchExtractionId: current.batchExtractionId }],
    })
  })

  it('stops a running Batch Extraction from the chat while a member is at work', () => {
    const running = { ...member('b'), executionStatus: 'RUNNING' as const, completed: false }
    const waiting = { summary: summary({ runningBatch: { completedMemberCount: 1, memberCount: 2 } }) }
    expect(step({ ...waiting, batches: [batch([member('a'), running])] })).toMatchObject({ key: 'project-running:batch-revision-2', busy: true,
      options: [{ action: 'stop-batch', label: 'Stop batch extraction', tone: 'danger', disabled: false }] })
    expect(step({ ...waiting, batches: [batch([member('a'), running])], busy: true })?.options[0]).toMatchObject({ disabled: true })
    // Every member finished, or the batches not read yet: nothing to stop.
    expect(step({ ...waiting, batches: [batch([member('a')])] })?.options).toEqual([])
    expect(step({ ...waiting, batches: null })?.options).toEqual([])
  })

  it('pilots a ready template on this document and the next ones, with a run of this document alone beside it', () => {
    expect(step()).toMatchObject({ key: 'pilot:revision-2', title: 'Try template on a few documents',
      picker: { initial: ['b', 'a', 'c'], limit: 5 }, options: [{ action: 'pilot', picks: true }, { action: 'run', label: 'Only this document' }, { action: 'review-schema', label: 'View template' }, { action: 'dismiss' }] })
    // Opening the current template from an older result still offers the named re-run of this document.
    expect(step({}, { latest: { ...latest('COMPLETED'), schemaRevisionId: 'revision-1' } })?.options[1])
      .toMatchObject({ action: 'run', label: RERUN_LABEL, tone: 'secondary' })
    // A schema saved here leads to the pilot before the summary is read again.
    expect(step({ summary: summary({ phase: 'schema' }) })?.key).toBe('pilot:revision-2')
    // Its own steps lead until the schema is ready.
    expect(step({}, { recordScope: null })?.key).toBe('scope')
    expect(step({}, { view: 'empty' })?.key).toBe('generate:0')
  })

  it('leads a pilot round\'s review: this document\'s Results, else the next document to review', () => {
    const pilot = { summary: summary({ extractedSourceDocumentCount: 3 }), batches: [batch([member('a', true), member('b'), member('c')])] }
    expect(step(pilot)).toMatchObject({ key: 'review:extraction-b', title: 'Review the trial results', detail: [['Progress', '1 of 3 documents reviewed']], options: [{ action: 'review' }] })
    // The next document waiting after this one, for Results to go on to once this review is saved.
    expect(step(pilot)?.following).toEqual({ name: 'c.pdf', target: { sourceDocumentId: 'c', extractionId: 'extraction-c', batchExtractionId: 'batch-revision-2' } })
    expect(step({ ...pilot, batches: [batch([member('a', true), member('b'), member('c', true)])] })?.following).toBeUndefined()
    expect(step(pilot, { resultsShown: true })).toMatchObject({ options: [], notice: expect.stringContaining('mark it as reviewed') })
    expect(step({ ...pilot, currentDocumentId: 'd' })).toMatchObject({ key: 'review-next:extraction-b', options: [
      { action: 'open-document', label: 'Next document · b.pdf', target: { sourceDocumentId: 'b', extractionId: 'extraction-b', batchExtractionId: 'batch-revision-2' } },
      { action: 'dismiss' }] })
    // Reviewed here, the round's next document after this one, round the round.
    expect(step({ ...pilot, batches: [batch([member('a'), member('b', true), member('c')])] })).toMatchObject({
      key: 'review-next:extraction-c', question: 'This document is reviewed. Open c.pdf next?' })
  })

  it('reviews earlier rounds of this template without promoting the newest round of another', () => {
    const older = batch([member('a')], 'revision-1')
    const foreign = { ...batch([member('c')], 'foreign-revision'), extractionSchemaId: 'other', createdAt: '2026-11-02T00:00:00.000Z' }
    expect(step({ summary: summary({ extractedSourceDocumentCount: 1 }), extractionSchemaId: 'schema',
      batches: [foreign, older], latest: { newest: ['extraction-a', 'extraction-c'], extractions: [], reviewed: [] } }))
      .toMatchObject({ key: 'review-next:extraction-a' })
  })

  it('goes on to the waiting document with the most missing values, the first after this one of equal counts', () => {
    const round = (members: BatchExtraction['members']) => ({ summary: summary({ extractedSourceDocumentCount: 4 }), batches: [batch(members)] })
    // From b: c and d wait, d with more missing.
    const ranked = round([member('a', true), member('b', false, 1), member('c', false, 2), member('d', false, 5)])
    expect(step(ranked)?.following).toMatchObject({ name: 'd.pdf' })
    // Opened elsewhere, or reviewed here: the one with the most missing, before this one in the round or not.
    expect(step({ ...round([member('a', false, 4), member('b', true), member('c', false, 1)]) })).toMatchObject({ key: 'review-next:extraction-a' })
    expect(step({ ...ranked, currentDocumentId: 'z' })).toMatchObject({ key: 'review-next:extraction-d' })
  })

  it('keeps leading a pilot round\'s review after the template changed, however this document was opened', () => {
    const revised = summary({ currentSchemaRevisionId: 'revision-3', extractedSourceDocumentCount: 3 })
    const round = batch([member('a'), member('b'), member('c')])
    const revision3 = { revision: { id: 'revision-3', number: 3, fieldCount: 6 } }
    expect(guidedWorkflow(revised).next).toMatchObject({ step: 'pilot', label: 'Review 3 trial results' })
    expect(step({ summary: revised, batches: [round], roundId: round.batchExtractionId, currentDocumentId: 'a' }, revision3))
      .toMatchObject({ key: 'review:extraction-a', title: 'Review the trial results' })
    // "Continue in chat" and a tab switch open the document without its round: the page still says to review.
    expect(step({ summary: revised, batches: [round], currentDocumentId: 'a' }, revision3)?.key).toBe('review:extraction-a')
    expect(step({ summary: revised, batches: [round], currentDocumentId: 'd' }, revision3)?.key).toBe('review-next:extraction-a')
  })

  it('leads the revised template\'s pilot to its review, not to another pilot, before the approval', () => {
    // The server's phase reached the approval with revision 2's pilot; revision 3's own pilot has run since.
    const revised = summary({ phase: 'approve', currentSchemaRevisionId: 'revision-3', currentSchemaRevisionReviewed: false })
    const revision3 = { revision: { id: 'revision-3', number: 3, fieldCount: 6 } }
    expect(guidedWorkflow(revised).next).toMatchObject({ step: 'pilot', label: 'Try the revised template on a few documents' })
    const older = batch([member('a', true), member('b')]), current = batch([member('a'), member('b'), member('c')], 'revision-3')
    expect(step({ summary: revised, batches: [older, current] }, revision3)).toMatchObject({ key: 'review:extraction-b', title: 'Review the trial results' })
    // Only revision 2's round waits: the revised template is still to pilot.
    expect(step({ summary: revised, batches: [older] }, revision3)?.key).toBe('pilot:revision-3')
  })

  describe('in the approve phase, which the server reaches at the pilot\'s first review', () => {
    const approve = (overrides: Partial<ProjectContextActivitySummary> = {}) =>
      summary({ phase: 'approve', currentSchemaRevisionReviewed: true, ...overrides })
    const options = (card: ReturnType<typeof step>) => card?.options.map(({ action, tone }) => `${action}:${tone}`)

    it('leads the rest of the round with the approval beside it, as the project page says, then the approval alone', () => {
      const half = { summary: approve(), batches: [batch([member('a'), member('b', true)])] }
      expect(guidedWorkflow(half.summary).next?.label).toBe('Approve template')
      expect(step(half)).toMatchObject({ key: 'review-next:extraction-a', title: 'Review the trial results', detail: [['Progress', '1 of 2 documents reviewed']] })
      expect(options(step(half))).toEqual(['open-document:positive', 'approve:secondary', 'dismiss:dismiss'])
      expect(step({ summary: approve(), batches: [batch([member('a', true), member('b', true)])] })).toMatchObject({
        key: 'approve:revision-2', question: 'Every trial document is reviewed. Is this template good for batch extraction?' })
      // Unread rounds may still wait: no claim that every pilot document is reviewed.
      expect(step({ ...half, batches: null })?.question).toBe('Is this template good for batch extraction?')
    })

    it('reviews a trial member stopped or failed partway with its saved values, never one still running', () => {
      const stopped = { ...member('a'), executionStatus: 'STOPPED' as const, completed: false }
      const running = { ...member('a'), executionStatus: 'RUNNING' as const, completed: false }
      const others = [member('b', true), member('c', true)]
      expect(step({ summary: approve(), batches: [batch([stopped, ...others])] })).toMatchObject({ key: 'review-next:extraction-a',
        detail: [['Progress', '2 of 3 documents reviewed']] })
      expect(step({ summary: approve(), batches: [batch([running, ...others])] })?.key).toBe('approve:revision-2')
    })

    it('counts every member in the round even after a new run', () => {
      // c can also be reviewed from the grid or its own extraction.
      const round = batch([member('a'), member('b', true), member('c')])
      const latest = { extractions: [], reviewed: [], newest: ['extraction-a', 'extraction-b', 'extraction-c2'] }
      expect(step({ summary: approve(), batches: [round], latest })).toMatchObject({ key: 'review-next:extraction-a',
        detail: [['Progress', '1 of 3 documents reviewed']] })
    })

    it('names a round\'s review by whether the round was a trial, as the server says', () => {
      const waiting = [member('a'), member('b', true)]
      expect(step({ summary: approve(), batches: [{ ...batch(waiting), trial: false }] })?.title).toBe('Review results')
      expect(step({ summary: approve({ schemaStabilised: true }), batches: [{ ...batch(waiting), trial: true }] })?.title).toBe('Review the trial results')
    })

    it('asks whether the template is good for batch extraction, or tries it on more documents first, at every approval (ADR 0041)', () => {
      const reviewed = { summary: approve(), batches: [batch([member('a', true), member('b', true)])], canUpload: true }
      expect(step({ ...reviewed, moreDocuments: 'ask' })?.options.map(({ action, label, tone }) => [action, label, tone])).toEqual([
        ['approve', 'Yes', 'positive'], ['more-documents', 'No, try it on more documents', 'secondary'], ['dismiss', expect.any(String), 'dismiss']])
      // No: the documents not tried yet (c and d) to tick, with the upload beside them, and the way back.
      const adding = step({ ...reviewed, moreDocuments: 'adding' })
      expect(adding).toMatchObject({ key: 'more-trial:revision-2', picker: { initial: ['c', 'd'], limit: 5 } })
      expect(adding?.picker?.documents.map(({ id }) => id)).toEqual(['c', 'd'])
      expect(adding?.options.map(({ action, label }) => [action, label]).slice(0, 3)).toEqual([
        ['pilot', 'Try on {n}'], ['upload', 'Upload documents'], ['skip-more', 'Back to the approval']])
      // Where the host cannot upload, the documents alone.
      expect(options(step({ ...reviewed, canUpload: false, moreDocuments: 'adding' }))).toEqual(['pilot:positive', 'skip-more:secondary', 'dismiss:dismiss'])
      // Every document tried: the upload leads, and waits while new ones are read.
      const all = { summary: approve(), batches: [batch(['a', 'b', 'c', 'd'].map((id) => member(id, true)))], canUpload: true }
      expect(options(step({ ...all, moreDocuments: 'adding' }))).toEqual(['upload:positive', 'skip-more:secondary', 'dismiss:dismiss'])
      expect(step({ ...all, moreDocuments: 'adding', uploading: true })).toMatchObject({ key: 'more-upload:revision-2', busy: true,
        notice: 'Reading the new documents…', options: [{ action: 'upload', disabled: true }, { action: 'skip-more' }, { action: 'dismiss' }] })
      // A round still to review comes first.
      expect(step({ summary: approve(), batches: [batch([member('a'), member('b', true)])], moreDocuments: 'adding' })?.key).toBe('review-next:extraction-a')
      // A re-approval asks the same, and offers the same trial.
      const reapproval = approve({ phase: 'review', currentSchemaRevisionId: 'revision-3' })
      const revision3 = { revision: { id: 'revision-3', number: 3, fieldCount: 6 } }
      expect(guidedWorkflow(reapproval).next?.label).toBe('Re-approve template')
      expect(step({ summary: reapproval, batches: all.batches, moreDocuments: 'ask' }, revision3)).toMatchObject({ key: 'approve:revision-3', title: 'Re-approve template',
        question: 'The template changed since its approval. Is this template good for batch extraction?',
        options: [{ action: 'approve', label: 'Yes' }, { action: 'more-documents' }, { action: 'dismiss' }] })
      expect(step({ summary: reapproval, batches: all.batches, moreDocuments: 'adding' }, revision3)?.key).toBe('more-trial:revision-3')
    })

    it('never strands the approval behind a pilot member re-run since, which can no longer be reviewed', () => {
      // a's pilot Extraction was followed by a run of a alone (extraction-a2), its document's latest, shown on a.
      const pilot = [batch([member('a'), member('b', true), member('c', true)])]
      const a2 = { ...latest('COMPLETED'), extractionId: 'extraction-a2', toCheck: 0 }
      expect(options(step({ summary: approve(), batches: pilot }))).toEqual(['open-document:positive', 'approve:secondary', 'dismiss:dismiss'])
      // On a, which shows a2, Open Results cannot lead to the pilot member. The approval leads.
      expect(step({ summary: approve(), batches: pilot, currentDocumentId: 'a' }, { latest: a2 })?.key).toBe('approve:revision-2')
      // A second pilot round that covers a again, whichever round this document was opened from.
      const again = [{ ...batch([member('a'), member('b', true), member('c', true)]), batchExtractionId: 'pilot-1' },
        { ...batch([{ ...member('a', true), extractionId: 'extraction-a2' }]), batchExtractionId: 'pilot-2', createdAt: '2026-11-02T00:00:00.000Z' }]
      for (const roundId of [null, 'pilot-1', 'pilot-2'])
        expect(options(step({ summary: approve(), batches: again, roundId }))).toContain('approve:secondary')
    })

    it('leaves a round of another revision to itself, even the one this document was opened from', () => {
      const revision3 = { revision: { id: 'revision-3', number: 3, fieldCount: 6 } }
      // Re-approval: the approved batch on revision 2 still has c and d to review.
      const revised = approve({ phase: 'review', currentSchemaRevisionId: 'revision-3', currentSchemaRevisionReviewed: false })
      const approved = batch([member('a', true), member('b', true), member('c'), member('d')])
      expect(step({ summary: revised, batches: [approved], roundId: approved.batchExtractionId }, revision3)).toMatchObject({
        key: 'approve:revision-3', title: 'Re-approve template' })
      // First approval of revision 3, this document opened from revision 2's pilot round.
      const older = batch([member('a'), member('b', true), member('c')]), current = batch([member('a', true), member('b', true)], 'revision-3')
      expect(step({ summary: approve({ currentSchemaRevisionId: 'revision-3' }), batches: [older, current], roundId: older.batchExtractionId },
        revision3)?.key).toBe('approve:revision-3')
    })
  })

  it('follows a running batch, asks for the approval, then points to the project page for the batch (ADR 0041)', () => {
    expect(step({ summary: summary({ runningBatch: { completedMemberCount: 1, memberCount: 3 } }) })).toMatchObject({ busy: true, notice: 'Extraction running · 1/3' })
    expect(step({ summary: summary({ phase: 'approve', currentSchemaRevisionReviewed: true }) })).toMatchObject({
      key: 'approve:revision-2', options: [{ action: 'approve', label: 'Yes' }, { action: 'more-documents' }, { action: 'dismiss' }] })
    const approved = summary({ phase: 'batch', schemaStabilised: true, currentSchemaRevisionReviewed: true, pendingExtractionSourceDocumentCount: 2 })
    expect(step({ summary: approved, batches: [batch([member('a', true), member('b', true)])] })).toMatchObject({ key: 'project-page:batch:revision-2',
      question: 'The template is approved. Extract the 2 documents left, review the results and export them on the project page.',
      options: [{ action: 'open-project', label: 'Open project page' }, { action: 'dismiss' }] })
    // An approved template's running batch is followed there too.
    expect(step({ summary: { ...approved, runningBatch: { completedMemberCount: 1, memberCount: 2 } } })?.options.map(({ action }) => action))
      .toEqual(['open-project'])
    // Running-batch estimates extend the existing notice line without duplicating "Extraction running".
    const now = Date.parse('2026-11-01T00:00:00.000Z')
    expect(
      guidedWorkflow(
        summary({
          runningBatch: {
            completedMemberCount: 1,
            memberCount: 3,
            estimatedCompletionAt: new Date(now + 6 * 60_000).toISOString(),
            estimateBasis: 'calibration',
          },
        }),
        { nowMs: now },
      ).waiting,
    ).toBe('Extraction running · 1/3 · about 6 min left')
    expect(
      guidedWorkflow(
        summary({
          runningBatch: {
            completedMemberCount: 1,
            memberCount: 3,
            estimatedCompletionAt: new Date(now + 6 * 60_000).toISOString(),
            estimateBasis: 'paused',
          },
        }),
        { nowMs: now },
      ).waiting,
    ).toBe('Extraction paused · 1/3')
    // Its results are reviewed in the grid there, and a finished project is exported there.
    const reviewingBatch = summary({ phase: 'review', schemaStabilised: true, currentSchemaRevisionReviewed: true, pendingExtractionSourceDocumentCount: 0,
      extractedSourceDocumentCount: 4, reviewedSourceDocumentCount: 2 })
    expect(step({ summary: reviewingBatch, batches: [batch([member('a'), member('b', true)], 'revision-2', false)] })?.key).toBe('project-page:review:revision-2')
    expect(step({ summary: { ...reviewingBatch, reviewedSourceDocumentCount: 4 } })).toMatchObject({ key: 'project-page:done:revision-2',
      question: 'Every document is extracted and reviewed. Export the results, or add more documents, on the project page.' })
    // This document's own results and its run again stay beside the project page.
    expect(step({ summary: { ...reviewingBatch, reviewedSourceDocumentCount: 4 } }, { latest: { ...latest('COMPLETED'), toCheck: 0 } })?.options
      .map(({ action, label, tone }) => [action, label, tone])).toEqual([['open-project', 'Open project page', 'positive'],
      ['review', 'Open Results', 'secondary'], ['run', RERUN_LABEL, 'secondary'], ['dismiss', expect.any(String), 'dismiss']])
  })

  it('asked to extract, offers this document alone or the project\'s ticked documents, as a pilot before the approval', () => {
    expect(extractStep({ ...base, project: project() }, 1)).toMatchObject({ key: 'extract:1', title: 'Extract',
      picker: { initial: ['b', 'a', 'c'], limit: 5 }, options: [
        { action: 'run', label: 'Only this document', disabled: false },
        { action: 'pilot', label: 'Documents in this project · {n}', picks: true, disabled: false },
        { action: 'dismiss' }] })
    // Approved, the project's documents are the project page's (ADR 0041).
    const approved = summary({ phase: 'batch', schemaStabilised: true, currentSchemaRevisionReviewed: true })
    const after = extractStep({ ...base, project: project({ summary: approved, batches: [batch([member('a', true)])] }) }, 2)
    expect(after.picker).toBeUndefined()
    expect(after.options).toMatchObject([{ action: 'run' }, { action: 'open-project', label: 'Documents in this project' }, { action: 'dismiss' }])
  })

  it('asked to extract, says why nothing can run: a running batch, the host\'s reason, or no template yet', () => {
    const running = extractStep({ ...base, run: null, project: project({ summary: summary({ runningBatch: { completedMemberCount: 0, memberCount: 2 } }) }) }, 1)
    expect(running).toMatchObject({ options: [{ action: 'pilot', disabled: false }, { action: 'dismiss' }] })
    expect(running.notice).toBeUndefined()
    expect(extractStep({ ...base, run: { available: false, unavailableReason: 'The document is still being indexed' } }, 1).notice)
      .toBe('The document is still being indexed')
    expect(extractStep({ ...base, view: 'empty', run: null, project: project() }, 1)).toMatchObject({
      notice: 'Nothing can be extracted until the template is ready.', options: [{ action: 'dismiss' }] })
  })

  it('exports each document\'s newest reviewed result', () => {
    const done = summary({ phase: 'review', schemaStabilised: true, currentSchemaRevisionReviewed: true, pendingExtractionSourceDocumentCount: 0,
      extractedSourceDocumentCount: 3, reviewedSourceDocumentCount: 3 })
    const pilot = { ...batch([member('a', true), member('b', true)]), batchExtractionId: 'pilot', createdAt: '2026-11-01T00:00:00.000Z' }
    const later = { ...batch([{ ...member('b'), extractionId: 'b-again' }, member('c', true)]), batchExtractionId: 'later', createdAt: '2026-11-02T00:00:00.000Z' }
    // b's newer result is not reviewed: its reviewed pilot result is exported.
    const results = exportableResults(project({ summary: done,
      batches: [{ ...later, createdAt: '2026-10-31T00:00:00.000Z' }, pilot] }))
    expect([...results].map(([id, { extractionId, batchExtractionId }]) => [id, extractionId, batchExtractionId])).toEqual([
      ['c', 'extraction-c', 'later'], ['a', 'extraction-a', 'pilot'], ['b', 'extraction-b', 'pilot']])
  })

  // a was run again alone (extraction-a2) after the pilot round, and reviewed at results 2 and decisions 3.
  const a2 = { sourceDocumentId: 'a', extractionId: 'extraction-a2', schemaRevisionId: 'revision-2', sourceRepresentationRevisionId: 'source-a',
    batchExtractionId: null as string | null, createdAt: '2026-11-02T00:00:00.000Z', completed: true,
    review: { snapshotVersion: 2, feedbackVersion: 3 } as { snapshotVersion: number; feedbackVersion: number } | null }
  // The project's read: each document's latest Extraction as its summary counts it, and the newest each document shows.
  const read = (extractions: (typeof a2)[], newest = ['extraction-a2', 'extraction-b', 'extraction-c', 'extraction-d']) =>
    ({ extractions, reviewed: extractions.filter(({ review }) => review), newest })
  // A pilot round's review, which the chat leads (the batch's is the project page's, ADR 0041).
  const reviewing = summary({ extractedSourceDocumentCount: 3, reviewedSourceDocumentCount: 2 })

  it('exports each document\'s newest review at its finalized cut, never unreviewed values', () => {
    const done = summary({ phase: 'review', schemaStabilised: true, currentSchemaRevisionReviewed: true, pendingExtractionSourceDocumentCount: 0,
      extractedSourceDocumentCount: 2, reviewedSourceDocumentCount: 2 })
    const exported = (latest: ProjectGuideInput['latest'], members = [member('a', true), member('b', true)]) =>
      [...exportableResults(project({ summary: done, batches: [batch(members)], latest }))]
        .map(([id, { extractionId, batchExtractionId, review }]) => [id, extractionId, batchExtractionId, review])
    // Without the project's read (an older server): the rounds' reviewed members, at their reviewed cut.
    expect(exported(null)).toEqual([['a', 'extraction-a', 'batch-revision-2', { snapshotVersion: 1, feedbackVersion: 0 }],
      ['b', 'extraction-b', 'batch-revision-2', { snapshotVersion: 1, feedbackVersion: 0 }]])
    // A (a2, run alone) is reviewed, then B (a3) completes without review while the export is open: A, never B nor a's older member.
    const b = { ...a2, sourceDocumentId: 'b', extractionId: 'extraction-b', batchExtractionId: 'batch-revision-2', review: { snapshotVersion: 1, feedbackVersion: 0 } }
    const a3 = { ...a2, extractionId: 'extraction-a3', createdAt: '2026-11-03T00:00:00.000Z', review: null }
    expect(exported({ extractions: [a3, b], reviewed: [a2, b], newest: ['extraction-a3', 'extraction-b'] })).toEqual([
      ['a', 'extraction-a2', null, { snapshotVersion: 2, feedbackVersion: 3 }], ['b', 'extraction-b', 'batch-revision-2', { snapshotVersion: 1, feedbackVersion: 0 }]])
    // A newest review of another revision is not this template's result.
    expect(exported({ extractions: [], reviewed: [{ ...a2, schemaRevisionId: 'revision-1' }], newest: [] })).toEqual([])
    // A round member completed without review is never exported.
    expect(exported(null, [member('a')])).toEqual([])
  })

  it('continues an explicitly opened round by extraction ID after newer runs on both documents', () => {
    const round = batch([member('a'), member('b')], 'revision-2', false)
    const context = { summary: reviewing, batches: [round], latest: read([a2], ['extraction-a2', 'extraction-b2']),
      currentDocumentId: 'a', roundId: round.batchExtractionId }
    const shown = { ...latest('COMPLETED'), extractionId: 'extraction-a' }
    expect(step(context, { latest: shown })).toMatchObject({
      key: 'review:extraction-a', following: { target: { sourceDocumentId: 'b', extractionId: 'extraction-b', batchExtractionId: round.batchExtractionId } },
    })
  })

  it('guides an unpinned document to its default run when a newer one exists', () => {
    const round = batch([member('a'), member('b', true), member('c')], 'revision-2', false)
    expect(step({ summary: reviewing, batches: [round], latest: read([a2]), currentDocumentId: 'a' }))
      .toMatchObject({ key: 'review-next:extraction-c', title: 'Review results' })
    // a2 stopped before it completed: the summary's latest is still a's member, but a shows a2.
    const stopped = read([{ ...a2, extractionId: 'extraction-a', batchExtractionId: 'batch-revision-2', review: null }])
    expect(step({ summary: reviewing, batches: [round], latest: stopped, currentDocumentId: 'd' })?.key).toBe('review-next:extraction-c')
    // Open on a, which shows a2, whatever the project's last read says; and no claim that a is reviewed.
    expect(step({ summary: reviewing, batches: [round], currentDocumentId: 'a' }, { latest: { ...latest('STOPPED'), extractionId: 'extraction-a2' } }))
      .toMatchObject({ key: 'review-next:extraction-c', question: 'Open c.pdf to review its values?' })
    // A member its document shows still waits, whatever the summary counts as its latest.
    const failed = { ...member('a'), executionStatus: 'FAILED' as const, completed: false }
    expect(step({ summary: reviewing, batches: [batch([failed, member('b', true), member('c')])],
      latest: read([{ ...a2, extractionId: 'extraction-a0', createdAt: '2026-10-31T00:00:00.000Z' }], ['extraction-a', 'extraction-b', 'extraction-c']),
      currentDocumentId: 'a' })?.key).toBe('review:extraction-a')
    // Before the approval, a pilot whose only waiting member a shows no more claims no fully reviewed pilot.
    const approve = summary({ phase: 'approve', currentSchemaRevisionReviewed: true, extractedSourceDocumentCount: 2, reviewedSourceDocumentCount: 1 })
    expect(step({ summary: approve, batches: [batch([member('a'), member('b', true)])], latest: stopped })).toMatchObject({
      key: 'approve:revision-2', question: 'Is this template good for batch extraction?' })
  })

  it('offers a finished run of a document alone, which no round holds, for review with the rounds\' members', () => {
    const unreviewed = read([{ ...a2, review: null }])
    const round = batch([member('a'), member('b', true), member('c', true)])
    expect(step({ summary: reviewing, batches: [round], latest: unreviewed })).toMatchObject({ key: 'review-next:extraction-a2', options: [
      { action: 'open-document', target: { sourceDocumentId: 'a', extractionId: 'extraction-a2', batchExtractionId: null } }, { action: 'dismiss' }] })
    expect(step({ summary: reviewing, batches: [round], latest: unreviewed, currentDocumentId: 'a' })?.key).toBe('review:extraction-a2')
    // Its own card keeps the run step's re-run: a run that saved no values can never be reviewed.
    expect(step({ summary: reviewing, batches: [round], latest: unreviewed, currentDocumentId: 'a' }, { resultsShown: true })?.options)
      .toEqual([expect.objectContaining({ action: 'run', label: 'Re-run extraction', tone: 'secondary' })])
    expect(step({ summary: reviewing, batches: [batch([member('b', true)])], latest: unreviewed })?.key).toBe('review-next:extraction-a2')
    // Of an older template, even in the pilot phase where every round counts, it leaves this document to its run again.
    const older = read([{ ...a2, review: null, schemaRevisionId: 'revision-1' }])
    expect(step({ summary: summary({ extractedSourceDocumentCount: 1 }), latest: older, currentDocumentId: 'a' },
      { latest: { ...latest('COMPLETED', 'revision-1'), extractionId: 'extraction-a2' } })?.key).toBe('run:extraction-a2')
  })

  it('keeps this document\'s own run controls ahead of the project', () => {
    expect(actions({ project: project(), latest: latest('RUNNING') })).toEqual(['pause', 'stop'])
  })
})

describe('offerText', () => {
  it('says the step\'s title and its question, or its notice', () => {
    expect(offerText(nextStep(base)!)).toBe('Run extraction: Run the extraction on letters.pdf?')
    expect(offerText(nextStep({ ...base, latest: latest('RUNNING') })!)).toBe('Extraction: Reading records · 3 of 14')
  })
})

describe('confirmedOption', () => {
  it('goes ahead with the step\'s lead option as the step stands now, dismissed or not', () => {
    const card = nextStep(base)!
    expect(confirmedOption(base, card)).toMatchObject({ card: { key: 'run:first' }, option: { action: 'run' } })
    expect(confirmedOption({ ...base, dismissed: new Set(['run:first']) }, card)?.option.action).toBe('run')
  })

  it('has nothing to go ahead with once the step moved on, or its lead option cannot', () => {
    const card = nextStep(base)!
    expect(confirmedOption({ ...base, latest: latest('RUNNING') }, card)).toBeNull()
    expect(confirmedOption({ ...base, run: { unavailableReason: 'Parsing.', available: false } }, card)).toBeNull()
    // A running Extraction offers nothing to agree to: its Pause and Stop are not a yes.
    expect(confirmedOption({ ...base, latest: latest('RUNNING') }, nextStep({ ...base, latest: latest('RUNNING') })!)).toBeNull()
  })

  it('keeps a stop that sending set aside, and reads the extract step afresh', () => {
    const ready = nextStep({ ...base, templateReady: true, templateShown: true })!
    expect(confirmedOption(base, ready)?.option.action).toBe('continue')
    const extract = extractStep(base, 4)
    expect(confirmedOption(base, extract)).toBeNull()
  })
})

describe('template blocker handling in chatGuide', () => {
  const summary = (overrides: Partial<ProjectContextActivitySummary> = {}): ProjectContextActivitySummary => ({
    phase: 'pilot',
    extractionCount: 0,
    extractedSourceDocumentCount: 0,
    reviewedSourceDocumentCount: 0,
    staleSourceDocumentCount: 0,
    pendingExtractionSourceDocumentCount: 4,
    currentSchemaRevisionId: 'revision-2',
    schemaStabilised: false,
    currentSchemaRevisionReviewed: false,
    lastActivityAt: '2026-11-01T00:00:00.000Z',
    runningBatch: null,
    ...overrides,
  })
  const documents = ['a', 'b', 'c'].map((id) => ({ id, name: `${id}.pdf` }))
  const project = (overrides: Partial<ProjectGuideInput> = {}): ProjectGuideInput => ({
    summary: summary(),
    documents,
    currentDocumentId: 'b',
    batches: [],
    latest: null,
    roundId: null,
    busy: false,
    error: null,
    ...overrides,
  })

  it('disables pilot and run in extractStep, projectStep, and moreDocumentsStep when a template blocker is active and offers recovery', () => {
    const conflict = { kind: 'conflict' as const, message: 'The template changed elsewhere. Reload it first.' }
    const openInput = { kind: 'open-input' as const, message: 'Save or Cancel the open edit first.' }
    const preview = { kind: 'historical-preview' as const, message: 'Close the historical preview first.' }

    // extractStep
    const ex = extractStep({ ...base, project: project(), blocker: openInput }, 1)
    expect(ex.notice).toBe('Save or Cancel the open edit first.')
    expect(ex.options.find((o) => o.action === 'pilot')?.disabled).toBe(true)
    expect(ex.options.find((o) => o.action === 'run')?.disabled).toBe(true)
    expect(ex.options.find((o) => o.action === 'open-edit')).toMatchObject({ label: 'Open edit', tone: 'secondary' })

    // projectStep (pilot) even when revision.id became null due to conflict
    const pr = nextStep({ ...base, revision: { id: null, number: 2, fieldCount: 6 }, project: project(), blocker: conflict })
    expect(pr?.notice).toBe('The template changed elsewhere. Reload it first.')
    expect(pr?.options.find((o) => o.action === 'pilot')?.disabled).toBe(true)
    expect(pr?.options.find((o) => o.action === 'reload-template')).toMatchObject({ label: 'Reload latest template' })

    // moreDocumentsStep
    const reviewed = {
      summary: summary({ phase: 'approve', currentSchemaRevisionReviewed: true }),
      batches: [{
        batchExtractionId: 'b1', projectContextId: 'p', schemaRevisionId: 'revision-2',
        extractionSchemaId: 's', extractionSchemaName: 'Letters', schemaRevisionNumber: 2,
        strategy: 'CATALOG' as const, executionStatus: 'COMPLETED' as const,
        createdAt: '2026-11-01T00:00:00.000Z', trial: true,
        members: [{ extractionId: 'e1', sourceDocumentId: 'a', sourceRepresentationRevisionId: 's1', executionStatus: 'COMPLETED' as const, completed: true, reviewable: true, missingCount: 0, currentReview: { snapshotVersion: 1, feedbackVersion: 0, createdAt: '2026-11-01T00:00:00.000Z', schemaRevisionId: 'revision-2' } }],
      }],
      moreDocuments: 'adding' as const,
    }
    const more = nextStep({ ...base, project: project(reviewed), blocker: preview })
    expect(more?.notice).toBe('Close the historical preview first.')
    expect(more?.options.find((o) => o.action === 'pilot')?.disabled).toBe(true)
    expect(more?.options.find((o) => o.action === 'close-preview')).toMatchObject({ label: 'Close preview' })

    // runningBatch disables pilot even when blocker is null
    const batchRunning = nextStep({ ...base, project: project({ ...reviewed, summary: summary({ phase: 'approve', currentSchemaRevisionReviewed: true, runningBatch: { completedMemberCount: 0, memberCount: 2 } }) }) })
    expect(batchRunning?.key).toBe('project-running')
  })

  it('does not add blocker notice onto scopeStep, and prefers live input.revision.id over lagging summary.currentSchemaRevisionId', () => {
    const openInput = { kind: 'open-input' as const, message: 'Save or Cancel the open edit first.' }
    const scope = nextStep({ ...base, recordScope: null, blocker: openInput })
    expect(scope?.key).toBe('scope')
    expect(scope?.notice).toBeUndefined()
    expect(scope?.options.some((o) => o.action === 'open-edit')).toBe(false)

    // Lagging summary says revision-1, live revision says revision-3 -> approve keys on revision-3
    const lagging = summary({ phase: 'approve', currentSchemaRevisionId: 'revision-1', currentSchemaRevisionReviewed: true })
    const approveStep = nextStep({ ...base, revision: { id: 'revision-3', number: 3, fieldCount: 6 }, project: project({ summary: lagging }) })
    expect(approveStep?.key).toBe('approve:revision-3')
  })

  it('keeps Studio Web workflow copy by default and adapts copy for Desktop capability flags (LOW #23)', () => {
    // Default (Studio Web): preserves few-shot guidance and project-wide export copy verbatim.
    const webCorrection = correctionStep(1, 2, false)
    expect(webCorrection.options[0]!.description).toContain('guide later extractions in this project')
    const webBatch = nextStep({
      ...base,
      project: project({ summary: summary({ phase: 'batch', schemaStabilised: true, currentSchemaRevisionReviewed: true, pendingExtractionSourceDocumentCount: 2 }) }),
    })
    expect(webBatch?.question).toBe('The template is approved. Extract the 2 documents left, review the results and export them on the project page.')

    // Desktop P1 capabilities disabled: omits few-shot guidance and project-wide grid/export promises.
    const desktopCorrection = correctionStep(1, 2, false, false)
    expect(desktopCorrection.options[0]!.description).not.toContain('guide later extractions')
    expect(desktopCorrection.options[0]!.description).toBe('Saved as your corrections of these values, as editing them in Results does.')

    const desktopCaps = { correctionsGuideFutureRuns: false, projectWideExport: false }
    const desktopBatch = nextStep({
      ...base,
      capabilities: desktopCaps,
      project: project({ summary: summary({ phase: 'batch', schemaStabilised: true, currentSchemaRevisionReviewed: true, pendingExtractionSourceDocumentCount: 2 }) }),
    })
    expect(desktopBatch?.question).not.toContain('export them on the project page')
    expect(desktopBatch?.question).toContain('Open the project page to extract the 2 documents left.')

    const desktopReview = nextStep({
      ...base,
      capabilities: desktopCaps,
      project: project({ summary: summary({ phase: 'review', schemaStabilised: true, currentSchemaRevisionReviewed: true, pendingExtractionSourceDocumentCount: 0, extractedSourceDocumentCount: 4, reviewedSourceDocumentCount: 2 }) }),
    })
    expect(desktopReview?.question).not.toContain('project page’s grid')
    expect(desktopReview?.question).toContain('Open each extracted document to review and export its results')

    const desktopDone = nextStep({
      ...base,
      latest: latest('COMPLETED'),
      capabilities: desktopCaps,
      project: project({ summary: summary({ phase: 'review', schemaStabilised: true, currentSchemaRevisionReviewed: true, pendingExtractionSourceDocumentCount: 0, extractedSourceDocumentCount: 4, reviewedSourceDocumentCount: 4 }) }),
    })
    expect(desktopDone?.question).toContain('Export each document from its Results view')

    // LOW #21: extractStep project option hint reflects Desktop per-document review while Web stays unchanged.
    const webExtract = extractStep({
      ...base,
      project: project({ summary: summary({ phase: 'batch', schemaStabilised: true, currentSchemaRevisionReviewed: true }) }),
    }, 1)
    expect(webExtract.options.find(o => o.action === 'open-project')?.hint).toBe('Extracted and reviewed on the project page')
    const desktopExtract = extractStep({
      ...base,
      capabilities: desktopCaps,
      project: project({ summary: summary({ phase: 'batch', schemaStabilised: true, currentSchemaRevisionReviewed: true }) }),
    }, 1)
    expect(desktopExtract.options.find(o => o.action === 'open-project')?.hint).toBe('Run on the project page; review each document in Results')
  })

  it('disables Run again with the current template when provider/template blocks running (MEDIUM #7)', () => {
    const halted = { ...latest('PAUSED', 'revision-1'), sameTemplate: false }
    // Provider unavailable: restartUnavailableReason disables restart and explains why.
    const blocked = nextStep({
      ...base,
      latest: halted,
      run: { available: false, unavailableReason: 'Configure an extraction model first.', restartUnavailableReason: 'Configure an extraction model first.' },
    })
    const restartOpt = blocked?.options.find(o => o.action === 'restart')
    expect(restartOpt?.disabled).toBe(true)
    expect(restartOpt?.description).toBe('Configure an extraction model first.')

    // Provider ready (only the halted job itself is open -> restartUnavailableReason === null): restart stays enabled.
    const ready = nextStep({
      ...base,
      latest: halted,
      run: { available: false, unavailableReason: 'Pause, resume, or stop the open extraction first.', restartUnavailableReason: null },
    })
    expect(ready?.options.find(o => o.action === 'restart')?.disabled).toBe(false)

    // Round 5 MEDIUM #8: When restartUnavailableReason is omitted (e.g. Web caller where run.available is false
    // solely because the halted extraction can still continue), Run again stays enabled for PAUSED and FAILED runs.
    for (const status of ['PAUSED', 'FAILED'] as const) {
      const webStep = nextStep({
        ...base,
        latest: { ...latest(status, 'revision-1'), sameTemplate: false },
        run: { available: false, unavailableReason: 'The latest Extraction can still continue: pause, resume or stop it in the chat.' },
      })
      expect(webStep?.options.find(o => o.action === 'restart')?.disabled).toBe(false)
    }
  })

  it('disables guided pilot actions when a saved template has zero fields or an executable blocker (Round 6 LOW #12)', () => {
    const zeroFieldRev = { id: 'revision-blank', number: 1, fieldCount: 0 }
    // Project pilot card disables Try on N when fieldCount === 0.
    const pilotCard = nextStep({
      ...base,
      revision: zeroFieldRev,
      run: { available: false, unavailableReason: 'Add at least one field before running the template.' },
      project: project({ summary: summary({ phase: 'pilot', currentSchemaRevisionId: 'revision-blank' }) }),
    })
    expect(pilotCard?.options.find(o => o.action === 'pilot')?.disabled).toBe(true)
    expect(pilotCard?.notice).toMatch(/at least one field/i)

    // Chat-triggered Extract step disables pilot when fieldCount === 0.
    const extractCard = extractStep({
      ...base,
      revision: zeroFieldRev,
      run: { available: false, unavailableReason: 'Add at least one field before running the template.' },
      project: project({ summary: summary({ phase: 'pilot', currentSchemaRevisionId: 'revision-blank' }) }),
    }, 1)
    expect(extractCard.options.find(o => o.action === 'pilot')?.disabled).toBe(true)

    // Approval "try on more documents" step also disables pilot when fieldCount === 0.
    const moreCard = nextStep({
      ...base,
      revision: zeroFieldRev,
      project: project({
        summary: summary({ phase: 'approve', currentSchemaRevisionId: 'revision-blank', currentSchemaRevisionReviewed: true }),
        moreDocuments: 'adding',
      }),
    })
    expect(moreCard?.options.find(o => o.action === 'pilot')?.disabled).toBe(true)
  })

  it('disables Save, Discard, and Not yet while a result-correction batch is saving (Round 18 #12)', () => {
    const idle = correctionStep(1, 2, false)
    expect(idle.options.find(o => o.action === 'save-corrections')?.disabled).toBe(false)
    expect(idle.options.find(o => o.action === 'discard-corrections')?.disabled).toBe(false)
    expect(idle.options.find(o => o.action === 'dismiss')?.disabled).toBe(false)

    const saving = correctionStep(1, 2, true)
    expect(saving.busy).toBe(true)
    expect(saving.options.find(o => o.action === 'save-corrections')?.disabled).toBe(true)
    expect(saving.options.find(o => o.action === 'discard-corrections')?.disabled).toBe(true)
    expect(saving.options.find(o => o.action === 'dismiss')?.disabled).toBe(true)
  })
})
