import type { RecordScope } from 'extraction/schema'
import { PILOT_BATCH_SELECTION_LIMIT, batchExtractionProgress, reviewableMember, type BatchExtraction,
  type BatchExtractionMember, type LatestExtraction } from '../shared/batchExtraction.contract'
import type { ExtractionExecutionStatus } from '../shared/extraction.contract'
import { CHAT_OFFER_LIMIT } from '../shared/schemaChat.contract'
import type { SchemaEditorSnapshot, TemplateRunBlocker } from './currentSchemaRevision'
import { REVISED_PILOT, guidedWorkflow } from './projectContexts/guidedWorkflow'
import { batchStoppable, batchWorking } from './stopBatchExtraction'
import type { ProjectContextActivitySummary } from './projectContexts/transport'
import { RECORD_SCOPE_QUESTION, RECORD_SCOPE_WORDS } from '../shared/recordScopeWords'

/** What the researcher can do from a step: the rail chat carries each key out (RailChat.tsx). */
export type StepAction =
  | 'generate'
  | 'stop-generation'
  | 'apply'
  | 'apply-run'
  | 'review-schema'
  | 'continue'
  | 'restart'
  | 'discard'
  | 'scope:records'
  | 'scope:document'
  | 'run'
  | 'review'
  | 'pause'
  | 'resume'
  | 'retry'
  | 'stop'
  | 'stop-batch'
  | 'compare'
  | 'pilot'
  | 'approve'
  | 'open-document'
  | 'more-documents'
  | 'upload'
  | 'skip-more'
  | 'open-project'
  | 'save-corrections'
  | 'discard-corrections'
  | 'open-edit'
  | 'reload-template'
  | 'close-preview'
  | 'dismiss'

export type StepOption = {
  action: StepAction
  label: string
  hint?: string
  /** Said as the option's title and description, not its name: what it does or why it waits. */
  description?: string
  /** Positive commits (one per step), secondary, destructive, or the way past the step (`dismiss`): a line to type in,
   *  its label the prompt. What is typed there is sent as a message of the conversation; Esc sets the step aside unsaid. */
  tone: 'positive' | 'secondary' | 'danger' | 'dismiss'
  disabled?: boolean
  /** Acts on the documents ticked in the step's picker: its label says their count where it reads `{n}`; refused with
   *  none ticked or past the limit. */
  picks?: boolean
  /** The document `open-document` opens, on its Extraction in its Batch Extraction. */
  target?: { sourceDocumentId: string; extractionId: string; batchExtractionId: string | null }
  /** Stop applies only to the batch named by the displayed card. */
  batchExtractionId?: string
}

export type ProjectDocument = { id: string; name: string }

/** The next step the chat offers: a question with numbered options, or a notice while work runs or waits. */
export type StepCard = {
  /** Kept locally for delayed confirmations. The visual key stays stable while the reader connects. */
  target?: ControlTarget
  /** Identifies the step for "Not yet": a dismissed key stays away until the step's key changes. */
  key: string
  title: string
  question?: string
  detail?: readonly (readonly [string, string])[]
  /** Why the step cannot go on, or where its controls are. */
  notice?: string
  error?: string
  /** Work is under way: the card shows a spinner. */
  busy?: boolean
  /** The project's documents to tick for the options that pick them, first ticked `initial`, at most `limit`. */
  picker?: { documents: readonly ProjectDocument[]; initial: readonly string[]; limit: number }
  options: readonly StepOption[]
  /** A review step's next document to review after this one, for Results' Mark as reviewed dialog. */
  following?: ReviewFollowing
}

/** The next document waiting for review, by name, and where opening it goes. */
export type ReviewFollowing = { name: string; target: NonNullable<StepOption['target']> }

/** The project around the open document, where the host knows it: its workflow's next step is the chat's too. */
export type ProjectGuideInput = {
  summary: ProjectContextActivitySummary
  /** The project's Source Documents, in its order. */
  documents: readonly ProjectDocument[]
  currentDocumentId: string
  /** The project's Batch Extractions; null until read. */
  batches: readonly BatchExtraction[] | null
  /** Each document's latest Extraction as the project's summary counts it, its most recently reviewed one, and the
   *  newest for each document and template (any state). Null until read. */
  latest: { extractions: readonly LatestExtraction[]; reviewed: readonly LatestExtraction[]; newest: readonly string[] } | null
  /** The Batch Extraction (a pilot round, or a batch) this document was opened from to review, if any. */
  roundId: string | null
  extractionSchemaId?: string | null
  runningBatchId?: string
  /** A batch start or an approval is under way. */
  busy: boolean
  /** Why the last batch start failed. */
  error: string | null
  /** The approval's other answer (ADR 0041): `adding` once the researcher chose to try the template on more documents,
   *  until a trial starts or they go back to the approval; `ask` otherwise. */
  moreDocuments?: 'ask' | 'adding'
  /** The host can add documents here: the trial on more documents offers their upload. */
  canUpload?: boolean
  /** Documents added here are still being uploaded or read. */
  uploading?: boolean
}

/** A confirmation is valid only for the inputs and command version on screen. */
export type ControlTarget = { selectionId: string; controlVersion: number; historyVisit?: number }

export type GuideInput = {
  view: SchemaEditorSnapshot['view']
  /** A generation runs: the first (`view` is generating) or a regeneration while the saved template stays shown. */
  generating?: boolean
  /** The model finished generating and the revision is committing to persistence (Stop is disabled). */
  committingGeneration?: boolean
  generationError: string | null
  /** A historical preview or a read-only inspection: the chat offers no schema step; runs follow `run` and `control`. */
  readOnly: boolean
  /** The host generates schemas (Generate schema is offered). */
  canGenerate: boolean
  /** A pre-generation message's reply is on its way. */
  asking: boolean
  instructionCount: number
  sourceDocumentName: string
  proposal: { added: number; removed: number; modified: number; unresolved: readonly string[]; canApply: boolean
    /** Proposed change to the template's record description (`_description`). */
    recordDescription?: { before: string; after: string } | null
    /** A template change for a request to change results (ADR 0037): applying it may also run the extraction. */
    reruns?: boolean } | null
  /** The saved Article/Catalog choice; undefined where the host has none to make. */
  recordScope: RecordScope | null | undefined
  revision: { id: string | null; number: number | null; fieldCount: number }
  /** Run extraction, where the host offers it: why it cannot start now, and whether it can. */
  run: { unavailableReason: string | null; available: boolean; restartUnavailableReason?: string | null } | null
  /** Pause, Resume, Retry and Stop for the displayed Extraction, where the host offers them: whether a command is under
   *  way, and why continuing waits (pending inputs) with what it continues with. */
  control: { busy: boolean; continueBlocked: string | null; continueDescription: string; pauseDescription: string } | null
  latest: {
    extractionId: string
    target?: ControlTarget
    /** Present on re-runs started from an existing extraction so Results ready can offer Compare. */
    previousExtractionId?: string | null
    schemaRevisionId: string
    status: ExtractionExecutionStatus
    /** The status line Results shows, e.g. "Reading records · 3 of 14". */
    progress: string | null
    toCheck: number | null
    /** Whether the revision it ran with, when not the current one, defines the same template (fields, record
     *  description and Article/Catalog) as the current revision: compared by the host; null until known. */
    sameTemplate?: boolean | null
  } | null
  /** Results is already in view: a finished run needs no step to open it. */
  resultsShown: boolean
  /** The Template view is already open: the steps after a generation need no way to it. */
  templateShown?: boolean
  /** A generation has just finished and the researcher has not yet chosen to go on: the chat stops at Template ready. */
  templateReady?: boolean
  /** This document's latest Extraction has just completed and the researcher has not yet chosen to go on: the chat stops
   *  at Results ready. */
  resultsReady?: boolean
  dismissed: ReadonlySet<string>
  project?: ProjectGuideInput | null
  /** Optional template-level blocker (`templateRunBlocker(snap)`): disables runs/pilots and offers inline recovery. */
  blocker?: TemplateRunBlocker | null
  /** Optional host capability flags (all default to `true` for Studio Web parity). */
  capabilities?: {
    /** Whether saved value corrections are fed into subsequent extractions as few-shot examples. */
    correctionsGuideFutureRuns?: boolean
    /** Whether the project page offers a project-wide review grid and export. */
    projectWideExport?: boolean
  }
}

const ACTIVE: ReadonlySet<ExtractionExecutionStatus> = new Set(['QUEUED', 'RUNNING', 'PAUSING', 'STOPPING'])
const notYet: StepOption = { action: 'dismiss', label: 'Something else? Say what to do instead…', tone: 'dismiss' }
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`
export const RUN_LABEL = 'Run extraction'
export const RERUN_LABEL = 'Re-run extraction'

/** The way to the template from the steps that follow its generation, unless it is already in view. */
const viewTemplate = (input: GuideInput): StepOption[] =>
  input.templateShown ? [] : [{ action: 'review-schema', label: 'View template', hint: 'See its fields', tone: 'secondary' }]

function blockerOption(
  input: GuideInput,
  blocker: TemplateRunBlocker | null | undefined,
): StepOption[] {
  if (!blocker) return []
  if (blocker.kind === 'open-input') {
    return input.templateShown
      ? []
      : [{ action: 'open-edit', label: 'Open edit', tone: 'secondary' }]
  }
  if (blocker.kind === 'conflict') {
    return [{ action: 'reload-template', label: 'Reload latest template', tone: 'secondary' }]
  }
  if (blocker.kind === 'historical-preview') {
    return [{ action: 'close-preview', label: 'Close preview', tone: 'secondary' }]
  }
  return []
}

/** Why Run cannot start, else what a run does: one record per catalogue entry or for the document, and that a new run
 *  keeps the results and review already saved. */
function runDescription(input: GuideInput, rerun: boolean): string {
  if (input.run?.unavailableReason) return input.run.unavailableReason
  const what = input.recordScope === 'records' ? 'Find the catalogue entries and extract one record per entry'
    : 'Extract one record from the whole document'
  return rerun ? `${what}. A new Extraction: the current results and your review stay saved.` : what
}

/** The displayed Extraction while it can still go on: its progress and its controls, the chat being their only place. */
function controlStep(input: GuideInput): StepCard | null {
  const { latest, control } = input
  if (!latest || !control || !(ACTIVE.has(latest.status) || latest.status === 'PAUSED' || latest.status === 'FAILED')) return null
  const stop: StepOption = { action: 'stop', label: 'Stop', tone: 'danger', disabled: control.busy,
    description: 'Stop the extraction; its saved values and decisions stay' }
  const continuing = (action: 'resume' | 'retry', label: string): StepOption => ({ action, label, tone: 'positive',
    disabled: control.busy || control.continueBlocked !== null, description: control.continueDescription })
  // Halted on an earlier template than the current one: continuing would keep that template, so running the current one
  // again leads, and Resume or Retry follows.
  const halted = latest.status === 'PAUSED' || latest.status === 'FAILED'
  const earlierTemplate = halted && !!input.run && input.revision.id !== null
    && latest.schemaRevisionId !== input.revision.id && latest.sameTemplate !== true
  // Only block restart on an explicit restartUnavailableReason or template blocker; generic run.available === false
  // is often caused by the halted extraction itself, which restart replaces atomically.
  const restartBlockedReason = input.run?.restartUnavailableReason ?? input.blocker?.message ?? null
  const restart: StepOption = {
    action: 'restart',
    label: 'Run again with the current template',
    tone: 'positive',
    disabled: control.busy || restartBlockedReason !== null,
    description: restartBlockedReason
      ?? `Runs ${input.revision.number !== null ? `template revision ${input.revision.number}` : 'the current template'}. This extraction stops only if the new one starts. Saved values and decisions stay.`,
  }
  const lead = (option: StepOption): StepOption[] => earlierTemplate ? [restart, { ...option, tone: 'secondary' }] : [option]
  const options: StepOption[] = latest.status === 'PAUSED' ? [...lead(continuing('resume', 'Resume extraction')), stop]
    : latest.status === 'FAILED' ? [...lead(continuing('retry', 'Retry extraction')), stop]
      : latest.status === 'QUEUED' || latest.status === 'RUNNING'
        ? [{ action: 'pause', label: 'Pause extraction', tone: 'secondary', disabled: control.busy, description: control.pauseDescription }, stop]
        // Pausing waits for the call under way; Stop still ends the extraction.
        : latest.status === 'PAUSING' ? [stop] : []
  return {
    key: `extraction:${latest.extractionId}`,
    target: latest.target,
    title: 'Extraction',
    notice: latest.status === 'PAUSING' ? 'Pausing…' : latest.status === 'STOPPING' ? 'Stopping…' : latest.progress ?? 'Working…',
    question: earlierTemplate
      ? `It ran with an earlier template. ${latest.status === 'FAILED' ? 'Retry' : 'Resume'} keeps that one. Run the current template instead? Sending new requests may incur additional charges.`
      : latest.status === 'FAILED' ? 'Retrying may incur another charge from the provider.' : undefined,
    error: latest.status === 'PAUSED' || latest.status === 'FAILED' ? control.continueBlocked ?? undefined : undefined,
    busy: ACTIVE.has(latest.status),
    options,
  }
}

/**
 * The step the chat offers next, worked out from the workspace's state alone: choose Article or Catalog, generate a
 * schema for it, review a proposal, run the extraction, follow it, then review its values. The model never chooses a
 * step: a message is answered, proposes a schema change (ADR 0023) or asks for what a step or dialog offers (ADR 0034), and
 * every action is still the researcher's, chosen from a step's options or with a "yes" said beside the step.
 */
export function nextStep(input: GuideInput): StepCard | null {
  const step = currentStep(input)
  return step && !input.dismissed.has(step.key) ? step : null
}

/** Local only. The model sees the step's text, never these extraction settings. */
export type OfferedExtraction = { modelBinding?: string; revisionId: string | null; draftVersion: number }

/** The step shown beside a message the researcher sends, and the documents ticked in it then (ADR 0034). */
export type ChatOffer = { card: StepCard; picked: readonly string[]; extraction?: OfferedExtraction }

/** What the chat offers as the model reads it beside a message: the step's title and its question (or notice). */
export const offerText = (card: StepCard) => {
  const question = card.question ?? card.notice
  return `${card.title}${question ? `: ${question}` : ''}`.slice(0, CHAT_OFFER_LIMIT)
}

/** Stops that sending a message sets aside for good (RailChat's setAside): their options only open a view or go on, so
 *  the step as it was stands for them. */
const SET_ASIDE_STOPS = ['template-ready:', 'results-ready:']

/**
 * What a message that agreed to the step it was sent beside (`card`, as it was then) goes ahead with: the step's lead
 * option as the step stands now, read again from the workspace's state; the step as it was for a stop that sending set
 * aside. Null when the step has moved on or offers nothing to go ahead with.
 */
export function confirmedOption(input: GuideInput, card: StepCard): { card: StepCard; option: StepOption } | null {
  const extract = /^extract:(\d+)$/.exec(card.key)
  const now = extract ? extractStep(input, Number(extract[1])) : currentStep(input)
  const step = now?.key === card.key ? now : SET_ASIDE_STOPS.some((prefix) => card.key.startsWith(prefix)) ? card : null
  if (step?.target?.controlVersion !== card.target?.controlVersion || step?.target?.selectionId !== card.target?.selectionId
    || step?.target?.historyVisit !== card.target?.historyVisit) return null
  const option = step?.options.find(({ tone, disabled }) => tone === 'positive' && !disabled)
  return step && option ? { card: step, option } : null
}

/** While this document's review waits, the next document waiting after it, whether or not its step is set aside. */
export function reviewFollowing(input: GuideInput): ReviewFollowing | null {
  const step = currentStep(input)
  return step?.key.startsWith('review:') ? step.following ?? null : null
}

function currentStep(input: GuideInput): StepCard | null {
  // A saved review or revision shown read-only takes no schema step; a run is still the host's to allow. The
  // open document's own run goes on before anything else; then the project's workflow leads, then this document.
  return (input.readOnly ? null : schemaStep(input)) ?? controlStep(input) ?? resultsReadyStep(input) ?? projectStep(input)
    ?? runStep(input)
}

/** Each completed run stops here before the workflow goes on: look at its results, or go on to the next step. */
function resultsReadyStep(input: GuideInput): StepCard | null {
  const { latest } = input
  if (!input.resultsReady || !latest || latest.status !== 'COMPLETED') return null
  const toCheck = latest.toCheck ?? 0
  const hasPrevious = Boolean(latest.previousExtractionId && latest.previousExtractionId !== latest.extractionId)
  return {
    key: `results-ready:${latest.extractionId}`,
    title: 'Results ready',
    question: input.resultsShown ? 'Continue once the results look right.'
      : toCheck ? `Look at the results? ${plural(toCheck, 'value')} to check.` : 'Look at the results before going on?',
    detail: latest.progress ? [['Result', latest.progress]] : undefined,
    options: [
      ...input.resultsShown ? [] : [{ action: 'review', label: 'Open Results', tone: 'positive' } as const],
      ...hasPrevious ? [{ action: 'compare', label: 'Compare with previous run', tone: 'secondary' } as const] : [],
      { action: 'continue', label: 'Continue', tone: input.resultsShown ? 'positive' : 'secondary' },
      notYet,
    ],
  }
}

/**
 * What to extract, once a chat message asked for it (`requested`, ADR 0027): this document alone, or the project's
 * documents ticked here. Before approval this offers a pilot of at most PILOT_BATCH_SELECTION_LIMIT. After
 * approval it opens the project page for batch selection. Separate batches may include the same documents.
 */
export function extractStep(input: GuideInput, request: number): StepCard {
  const { run, project } = input
  const blocker = input.blocker ?? null
  const options: StepOption[] = []
  if (run)
    options.push({ action: 'run', label: 'Only this document', hint: input.sourceDocumentName, tone: 'secondary',
      disabled: !run.available || blocker !== null, description: runDescription(input, input.latest !== null) })
  const schemaReady = input.view === 'editing' && input.recordScope !== null && input.revision.id !== null
  const hasFields = input.revision.fieldCount > 0
  const schemaExecutable = schemaReady && hasFields
  const emptyFieldsNotice = schemaReady && !hasFields ? 'Add at least one field before extracting.' : null
  let picker: StepCard['picker']
  if (project && schemaReady) {
    const { summary, documents, currentDocumentId } = project
    const projectWideExport = input.capabilities?.projectWideExport ?? true
    // Approved, the project's documents are extracted on the project page (ADR 0041); before, a pilot from this
    // document on.
    if (summary.schemaStabilised)
      options.push({
        action: 'open-project',
        label: 'Documents in this project',
        hint: projectWideExport
          ? 'Extracted and reviewed on the project page'
          : 'Run on the project page; review each document in Results',
        tone: 'positive',
      })
    else {
      picker = {
        documents,
        initial: [currentDocumentId, ...documents.map(({ id }) => id).filter((id) => id !== currentDocumentId)]
          .filter((id) => documents.some((document) => document.id === id))
          .slice(0, 3),
        limit: PILOT_BATCH_SELECTION_LIMIT,
      }
      options.push({ action: 'pilot', label: 'Documents in this project · {n}', tone: 'positive', picks: true,
        hint: `Until the template is approved, try it on at most ${plural(PILOT_BATCH_SELECTION_LIMIT, 'document')}`,
        disabled: !schemaExecutable || project.busy || blocker !== null || documents.length === 0 })
    }
  }
  const blocked = options.every(({ disabled }) => disabled)
  const recovery = blockerOption(input, blocker)
  return {
    key: `extract:${request}`,
    title: 'Extract',
    question: 'Which documents should be extracted?',
    notice: !blocked && blocker === null && emptyFieldsNotice === null ? undefined
      : blocker?.message ?? emptyFieldsNotice ?? run?.unavailableReason ?? 'Nothing can be extracted until the template is ready.',
    error: project?.error ?? undefined,
    picker,
    options: [...options, ...recovery, notYet],
  }
}

/**
 * What a request to change results needs that no listed value can take, though the template holds it (ADR 0042):
 * records the extraction missed, or a value the chat could not find in the source. Offered as this document's run again,
 * with the template as it is; a template that is wrong for it is proposed as a template change instead (ADR 0037).
 */
export function rerunOfferStep(input: GuideInput, request: number, reason: string): StepCard {
  const run = input.run
  return {
    key: `rerun-offer:${request}`,
    title: 'Run extraction again',
    question: 'The template can hold this, but the results have no value to change for it. Run the extraction again?',
    detail: [['Why', reason]],
    notice: !run ? 'This document cannot be extracted here.' : run.unavailableReason ?? undefined,
    options: [
      { action: 'run', label: RERUN_LABEL, tone: 'positive', disabled: !run?.available, description: runDescription(input, true) },
      notYet,
    ],
  }
}

/**
 * The changes a chat message proposed to the results (ADR 0035), until the researcher saves or discards them. Each
 * value's change shows on the value itself in Results, as a template change shows in the Template view, so the step
 * only counts them.
 */
export function correctionStep(request: number, count: number, saving: boolean, correctionsGuideFutureRuns = true): StepCard {
  return {
    key: `correct:${request}`,
    title: 'Change results',
    question: `Save ${plural(count, 'change')}?`,
    busy: saving,
    options: [
      { action: 'save-corrections', label: 'Save', tone: 'positive', disabled: saving,
        description: correctionsGuideFutureRuns
          ? 'Saved as your corrections of these values, as editing them in Results does; like those, the saved values guide later extractions in this project.'
          : 'Saved as your corrections of these values, as editing them in Results does.' },
      { action: 'discard-corrections', label: 'Discard', tone: 'secondary', disabled: saving },
      { ...notYet, disabled: saving },
    ],
  }
}

/**
 * The project's next step (guidedWorkflow, the server's phase): pilot the schema on a few documents, review the pilot,
 * approve the schema, extract the rest, review the results. Starting, approving and opening the next document to
 * review all happen here, so no other place leads the workflow.
 */
function projectStep(input: GuideInput): StepCard | null {
  const project = input.project
  if (!project) return null
  const { summary, documents, batches, currentDocumentId } = project
  const workflow = guidedWorkflow(summary)
  if (workflow.waiting) {
    // A project can have several unfinished rounds, including on the same PDF.
    // Prefer the opened round. Never let a stale card stop a different batch.
    const pinned = project.roundId ?? project.runningBatchId
    const candidates = (batches ?? []).filter(batch => (
      (project.extractionSchemaId ? batch.extractionSchemaId === project.extractionSchemaId
        : batch.schemaRevisionId === summary.currentSchemaRevisionId)
      && (!pinned || batch.batchExtractionId === pinned) && batchStoppable(batch)
    ))
    const running = candidates.find(batchWorking) ?? candidates[0]
    const estimate = running && running.batchExtractionId === project.runningBatchId && summary.runningBatch?.estimateBasis !== 'paused'
      ? summary.runningBatch : undefined
    const notice = running ? guidedWorkflow({ ...summary, runningBatch: {
      ...(batchWorking(running) ? estimate : { estimateBasis: 'paused' as const }),
      memberCount: running.members.length,
      completedMemberCount: running.members.filter(m => ['COMPLETED', 'STOPPED', 'FAILED'].includes(m.executionStatus)).length,
    } }).waiting : workflow.waiting
    return { key: running ? `project-running:${running.batchExtractionId}` : 'project-running',
      title: 'Batch extraction', notice: notice ?? undefined, busy: true, error: project.error ?? undefined,
      detail: running ? [['Template', `${running.extractionSchemaName} · Template Revision ${running.schemaRevisionNumber}`],
        ['Batch', running.batchExtractionId.slice(0, 8)]] : undefined,
      options: [
        // An approved template's batch is followed on the project page (ADR 0041); a trial round, here.
        ...summary.schemaStabilised ? [{ action: 'open-project', label: 'Open project page', tone: 'secondary' } as const] : [],
        ...!running ? [] : [{ action: 'stop-batch', label: 'Stop batch extraction', tone: 'danger', disabled: project.busy,
          batchExtractionId: running.batchExtractionId,
          description: 'Stop unfinished work in this batch only. Finished documents keep their results.' } as const]] }
  }
  const blocker = input.blocker ?? null
  const schemaReady = input.view === 'editing' && input.recordScope !== null && input.revision.id !== null
  const hasFields = input.revision.fieldCount > 0
  const schemaExecutable = schemaReady && hasFields
  // A schema saved here moves the phase on before the project's summary is read again.
  const next = workflow.next?.step === 'schema' && schemaReady ? { step: 'pilot' as const, label: 'Try template on a few documents', action: 'pilot' as const } : workflow.next
  const projectWideExport = input.capabilities?.projectWideExport ?? true
  // Every document extracted and reviewed: what is left is the dataset.
  if (!next) {
    const page = projectPageStep(project, `done:${summary.currentSchemaRevisionId}`,
      projectWideExport
        ? 'Every document is extracted and reviewed. Export the results, or add more documents, on the project page.'
        : 'Every document is extracted and reviewed. Export each document from its Results view, or add more documents on the project page.')
    // The dataset is the project page's; this document's own run (its results, a run again) stays the chat's, beside it.
    const own = runStep(input)
    return !own ? page : { ...page, notice: own.notice,
      options: [page.options[0]!, ...own.options.filter(({ action }) => action !== 'dismiss').map((option) => ({ ...option, tone: 'secondary' as const })), notYet] }
  }
  const revisionId = input.revision.id ?? summary.currentSchemaRevisionId
  if (next.step === 'pilot' && next.action === 'pilot') {
    // A round of this revision with values to review leads before another pilot: a revision piloted after the server's
    // phase reached the approval has no phase of its own to say so.
    const review = reviewStep(input, project, (batch) => batch.schemaRevisionId === revisionId)
    if (review) return review
    if (input.view !== 'editing' || input.recordScope === null) return null
    if (!schemaReady && blocker === null) return null
    const initial = [currentDocumentId, ...documents.map(({ id }) => id).filter((id) => id !== currentDocumentId)]
      .filter((id) => documents.some((document) => document.id === id)).slice(0, 3)
    const pilotDisabled = !schemaExecutable || project.busy || blocker !== null || documents.length === 0
    const pilotNotice = blocker?.message ?? (!hasFields ? 'Add at least one field before trying the template.' : undefined)
    return {
      key: `pilot:${input.revision.id ?? 'blocked'}`,
      title: next.label === REVISED_PILOT ? next.label : 'Try template on a few documents',
      question: `Check the results on a few before extracting all ${plural(documents.length, 'document')}?`,
      detail: [['Template', `${input.revision.number !== null ? `revision ${input.revision.number} · ` : ''}${plural(input.revision.fieldCount, 'field')}`]],
      notice: pilotNotice,
      error: project.error ?? undefined,
      picker: { documents, initial, limit: PILOT_BATCH_SELECTION_LIMIT },
      options: [
        { action: 'pilot', label: 'Try on {n}', tone: 'positive', picks: true, disabled: pilotDisabled },
        ...(input.run ? [{ action: 'run', label: input.latest ? RERUN_LABEL : 'Only this document',
          hint: 'One Extraction here, without trying other documents', tone: 'secondary',
          disabled: !input.run.available || blocker !== null, description: runDescription(input, input.latest !== null) } as const] : []),
        ...viewTemplate(input),
        ...blockerOption(input, blocker),
        notYet,
      ],
    }
  }
  if (next.step === 'pilot')
    // A round of an earlier revision still counts within the selected template.
    return reviewStep(input, project, () => true)
  if (next.step === 'approve') {
    const approve = { action: 'approve', label: next.label, disabled: project.busy || !revisionId || blocker !== null } as const
    // The server's phase turns to the approval at the pilot's first review: the round's review leads, with the approval
    // beside it, so other unreviewed runs need not block an approval.
    return reviewStep(input, project, (batch) => batch.schemaRevisionId === revisionId, { ...approve, tone: 'secondary' })
      ?? moreDocumentsStep(input, project, revisionId) ?? {
      // The approval asks whether the template is ready for the batch (ADR 0041); not yet, it is tried on more documents.
      key: `approve:${revisionId}`,
      title: next.label,
      question: `${next.label === 'Re-approve template' ? 'The template changed since its approval. '
        // Unread rounds may still wait for review, and a pilot document's latest Extraction may be its own, unreviewed.
        : batches === null || summary.extractedSourceDocumentCount > summary.reviewedSourceDocumentCount ? ''
          : 'Every trial document is reviewed. '}Is this template good for batch extraction?`,
      notice: blocker?.message,
      options: [{ ...approve, label: 'Yes', tone: 'positive',
        description: projectWideExport
          ? 'Approves it for the whole project; the batch is extracted and reviewed on the project page'
          : 'Approves it for the whole project; run batch extraction on the remaining documents from the project page' },
      { action: 'more-documents', label: 'No, try it on more documents', tone: 'secondary' }, ...blockerOption(input, blocker), notYet],
    }
  }
  // After the approval the project page carries the work (ADR 0041): extracting the rest, reviewing it in the grid, and
  // exporting. The chat points there.
  if (next.step === 'batch') return projectPageStep(project, `batch:${revisionId}`,
    projectWideExport
      ? `The template is approved. Extract ${
          summary.pendingExtractionSourceDocumentCount > 0 ? `the ${plural(summary.pendingExtractionSourceDocumentCount, 'document')} left` : 'the documents'
        }, review the results and export them on the project page.`
      : `The template is approved. Open the project page to extract ${
          summary.pendingExtractionSourceDocumentCount > 0 ? `the ${plural(summary.pendingExtractionSourceDocumentCount, 'document')} left` : 'the documents'
        }.`)
  if (next.step === 'review') return projectPageStep(project, `review:${revisionId}`,
    projectWideExport
      ? 'Review the batch results in the project page’s grid, then export them there.'
      : 'Open each extracted document to review and export its results, or return to the project page.')
  return null
}

/** The project page's step after the approval: extracting, reviewing in the grid and exporting happen there (ADR 0041). */
function projectPageStep(project: ProjectGuideInput, stage: string, question: string): StepCard {
  return {
    key: `project-page:${stage}`,
    title: 'Batch extraction',
    question,
    error: project.error ?? undefined,
    options: [{ action: 'open-project', label: 'Open project page', tone: 'positive' }, notYet],
  }
}

/** The documents with no Extraction on the revision yet, in the project's order: neither in a round of it nor run alone
 *  on it. */
function untried(project: ProjectGuideInput, revisionId: string | null): string[] {
  const tried = new Set([
    ...(project.batches ?? []).filter((batch) => batch.schemaRevisionId === revisionId).flatMap((batch) => batch.members.map((member) => member.sourceDocumentId)),
    ...(project.latest?.extractions ?? []).filter((run) => run.schemaRevisionId === revisionId).map((run) => run.sourceDocumentId),
  ])
  return project.documents.map(({ id }) => id).filter((id) => !tried.has(id))
}

/**
 * The approval's "No, try it on more documents" (ADR 0041): the documents not tried on this revision yet to tick, or
 * the upload of new ones. Starting the trial, or going back, leads to the approval again (after the trial's review).
 */
function moreDocumentsStep(input: GuideInput, project: ProjectGuideInput, revisionId: string | null): StepCard | null {
  if (project.moreDocuments !== 'adding' || project.batches === null) return null
  const blocker = input.blocker ?? null
  const schemaExecutable = input.view === 'editing' && input.recordScope !== null && input.revision.id !== null && input.revision.fieldCount > 0
  const left = untried(project, revisionId)
  const skip: StepOption = { action: 'skip-more', label: 'Back to the approval', tone: 'secondary' }
  const upload: StepOption[] = project.canUpload ? [{ action: 'upload', label: 'Upload documents', tone: left.length > 0 ? 'secondary' : 'positive',
    disabled: project.uploading, description: 'Add PDFs to this project' }] : []
  if (left.length > 0) {
    const pilotDisabled = !schemaExecutable || project.busy || blocker !== null
    const pilotNotice = blocker?.message ?? (input.revision.fieldCount === 0 ? 'Add at least one field before trying the template.' : undefined)
    return {
      key: `more-trial:${revisionId}`,
      title: 'Try template on more documents',
      question: 'Which documents should the template be tried on?',
      notice: pilotNotice ?? (project.uploading ? 'Reading the new documents…' : undefined),
      error: project.error ?? undefined,
      picker: { documents: project.documents.filter(({ id }) => left.includes(id)), initial: left.slice(0, PILOT_BATCH_SELECTION_LIMIT),
        limit: PILOT_BATCH_SELECTION_LIMIT },
      options: [
        { action: 'pilot', label: 'Try on {n}', tone: 'positive', picks: true, disabled: pilotDisabled },
        ...upload,
        skip,
        ...blockerOption(input, blocker),
        notYet,
      ],
    }
  }
  return {
    key: `more-upload:${revisionId}`,
    title: 'Try template on more documents',
    question: project.uploading ? undefined : upload.length ? 'Every document has been tried. Upload more to try the template on.'
      : 'Every document has been tried. Add more on the project page to try the template on.',
    notice: project.uploading ? 'Reading the new documents…' : undefined,
    busy: project.uploading,
    options: [...upload, skip, notYet],
  }
}

/**
 * The review of a round (a Batch Extraction) that counts: the one this document was opened from while it has values
 * waiting, else the newest that has; then the finished runs of a document alone that wait, which no round holds. This
 * document's review if it waits, else the next document after this one. `also` stands beside the review: the
 * approval, in the approve phase.
 */
function reviewStep(input: GuideInput, project: ProjectGuideInput, counts: (run: { schemaRevisionId: string }) => boolean,
  also?: StepOption): StepCard | null {
  if (project.batches === null) return null
  // "Open Results" acts on this view. A different extraction must be opened by its own ID.
  const shown = (sourceDocumentId: string, extractionId: string) => sourceDocumentId === project.currentDocumentId && input.latest
    ? input.latest.extractionId === extractionId : project.latest?.newest.includes(extractionId) ?? true
  const rounds = project.extractionSchemaId
    ? project.batches.filter(batch => batch.extractionSchemaId === project.extractionSchemaId)
    : project.batches
  const opened = rounds.find((batch) => batch.batchExtractionId === project.roundId)
  // Inside an explicitly opened round, the next-document link names the exact extraction,
  // even when a newer run has since become the document's default.
  const waiting = (member: BatchExtractionMember) => reviewableMember(member) && !member.currentReview && (
    shown(member.sourceDocumentId, member.extractionId)
    || (member.sourceDocumentId !== project.currentDocumentId && opened?.members.includes(member))
  )
  const round = opened && counts(opened) && opened.members.some(waiting) ? opened
    : rounds.find(batch => counts(batch) && batch.members.some(waiting))
  const queue = [...(round?.members ?? []).map((member) => ({ ...member, batchExtractionId: round!.batchExtractionId as string | null, waits: waiting(member) })),
    // A run alone of an older template is its document's to run again, not to review.
    ...(project.latest?.extractions ?? []).filter((run) => run.batchExtractionId === null && run.completed && !run.review
      && run.schemaRevisionId === project.summary.currentSchemaRevisionId && counts(run) && shown(run.sourceDocumentId, run.extractionId))
      .map((run) => ({ ...run, currentReview: null, missingCount: null, waits: true }))]
  // The waiting document with the most values found missing, where a review likely finds most to do; of equal counts the
  // first after this one, round the queue. A run alone, whose count is not read, comes after every round member.
  const nextWaiting = (from: number, skip: (sourceDocumentId: string) => boolean) => {
    const around = [...queue.slice(from + 1), ...queue.slice(0, from + 1)].filter(({ waits, sourceDocumentId }) => waits && !skip(sourceDocumentId))
    const most = (entry: (typeof around)[number]) => entry.missingCount ?? -1
    return around.reduce<(typeof around)[number] | undefined>((best, entry) => !best || most(entry) > most(best) ? entry : best, undefined)
  }
  if (!queue.some(({ waits }) => waits)) return null
  // Before the schema's approval every review is its pilot's.
  // The round says whether it was a trial; a document run alone is one before the template's approval.
  const trial = round?.trial ?? !project.summary.schemaStabilised
  const title = trial ? 'Review the trial results' : 'Review results'
  const progress = round && batchExtractionProgress(round)
  const detail: [string, string][] | undefined = progress && [['Progress', `${progress.reviewed} of ${plural(progress.reviewable, 'document')} reviewed`]]
  const mine = queue.filter(({ sourceDocumentId }) => sourceDocumentId === project.currentDocumentId)
  const here = mine.find(({ waits }) => waits) ?? mine[0]
  const nameOf = (sourceDocumentId: string) => project.documents.find(({ id }) => id === sourceDocumentId)?.name ?? 'the next document'
  if (here?.waits) {
    // Another document waiting: where saving this review may go on to.
    const after = nextWaiting(queue.indexOf(here), (sourceDocumentId) => sourceDocumentId === project.currentDocumentId)
    return {
      key: `review:${here.extractionId}`,
      title,
      question: input.resultsShown ? undefined : trial ? 'Review the trial results and decide how to proceed.' : 'Check each value against its source in Results, then mark it as reviewed.',
      notice: input.resultsShown ? 'Check each value against its highlighted source, then mark it as reviewed.' : undefined,
      detail,
      options: [...input.resultsShown ? [] : [{ action: 'review', label: 'Open Results', tone: 'positive' } as const],
        // A run alone keeps its re-run: one that saved no values can never be reviewed.
        ...here.batchExtractionId === null && input.run ? [{ action: 'run', label: RERUN_LABEL, tone: 'secondary', disabled: !input.run.available,
          description: runDescription(input, true) } as const] : [], ...also ? [also] : []],
      following: after && { name: nameOf(after.sourceDocumentId),
        target: { sourceDocumentId: after.sourceDocumentId, extractionId: after.extractionId, batchExtractionId: after.batchExtractionId } },
    }
  }
  const next = nextWaiting(here ? queue.indexOf(here) : -1, () => false)!
  const name = nameOf(next.sourceDocumentId)
  return {
    key: `review-next:${next.extractionId}`,
    title,
    // Not waiting is not reviewed: this document's member may have no values to review, or a newer run of its own.
    question: here?.currentReview ? `This document is reviewed. Open ${name} next?` : `Open ${name} to review its values?`,
    detail,
    options: [{ action: 'open-document', label: `Next document · ${name}`, tone: 'positive',
      target: { sourceDocumentId: next.sourceDocumentId, extractionId: next.extractionId, batchExtractionId: next.batchExtractionId } },
      ...also ? [also] : [], notYet],
  }
}

/** Generating, generating again, a proposal, or the Record Scope: the schema's own next step, if it has one. */
function schemaStep(input: GuideInput): StepCard | null {
  if (input.view === 'generating')
    return { key: 'generating', title: 'Template Suggestion',
      notice: input.committingGeneration ? 'Saving the generated template…' : 'Producing template from the document…',
      busy: true,
      options: [{ action: 'stop-generation', label: 'Stop generating', tone: 'danger', disabled: Boolean(input.committingGeneration) }] }
  // A regeneration keeps the saved template in view while it runs: the chat offers its Stop all the same.
  if (input.view === 'editing' && input.generating)
    return { key: 'generating', title: 'Template Suggestion',
      notice: input.committingGeneration
        ? 'Saving the generated template…'
        : 'Producing a new template from the document; the current one stays until it is ready…',
      busy: true,
      options: [{ action: 'stop-generation', label: 'Stop generating', tone: 'danger', disabled: Boolean(input.committingGeneration) }] }
  if (input.view === 'empty' || input.view === 'failed') {
    if (!input.canGenerate) return null
    // Article or Catalog first: it says what one record of the template is, so the suggestion is made for it.
    if (input.recordScope === null) return scopeStep(input, 'first')
    const kept = input.instructionCount > 0 ? ` (${plural(input.instructionCount, 'instruction')})` : ''
    const other = input.recordScope === 'records' ? 'document' : 'records'
    return {
      // A new instruction asks again after "Not yet".
      key: `generate:${input.instructionCount}`,
      title: 'Generate template',
      question: input.view === 'failed' ? 'Try generating the template again?' : `Suggest a template from ${input.sourceDocumentName}?`,
      detail: [
        ...input.recordScope ? [['Records', RECORD_SCOPE_WORDS[input.recordScope].perDocument] as const] : [],
        ['Instructions', input.instructionCount > 0 ? `${input.instructionCount} kept for generation` : 'none yet'],
      ],
      error: input.view === 'failed' ? input.generationError ?? undefined : undefined,
      options: [
        { action: 'generate', label: `Generate template${kept}`, tone: 'positive', disabled: input.asking },
        ...input.recordScope ? [{ action: `scope:${other}`, label: `Switch to ${RECORD_SCOPE_WORDS[other].long.toLowerCase()}`, tone: 'secondary' } as const] : [],
        // Not like this: say how, in the step itself.
        { ...notYet, label: 'Tell me what to focus on, or ask about the document…' },
      ],
    }
  }
  if (input.proposal) {
    const { added, removed, modified, unresolved, canApply, reruns, recordDescription } = input.proposal
    const counts = [
      recordDescription && 'record description updated',
      added && `+${added} added`,
      removed && `−${removed} removed`,
      modified && `~${modified} changed`,
    ].filter(Boolean).join(' · ')
    // A change for a request to change results is applied and run in one choice; the run still waits for it (ADR 0037).
    const run = reruns && input.run ? input.run : null
    return {
      key: 'proposal',
      title: 'Proposed template change',
      question: run ? 'Apply these changes and extract again?' : 'Apply these changes to the template?',
      detail: [
        ['Changes', counts || 'none'],
        ...(recordDescription ? [['Record description', recordDescription.after] as const] : []),
      ],
      notice: unresolved.length > 0 ? unresolved.join(' ') : undefined,
      options: [
        // While no run can start, applying alone leads.
        ...run ? [{ action: 'apply-run', label: 'Apply and extract again', tone: run.available ? 'positive' : 'secondary', disabled: !canApply || !run.available,
          description: run.unavailableReason ?? 'Saves the template and extracts this document again.' } as const] : [],
        { action: 'apply', label: run ? 'Apply only' : 'Apply changes', tone: run?.available ? 'secondary' : 'positive', disabled: !canApply },
        { action: 'review-schema', label: 'Review in the Template view', hint: 'Accept or reject each change', tone: 'secondary' },
        { action: 'discard', label: 'Discard', tone: 'danger' },
      ],
    }
  }
  // Each generation stops here before anything runs: look at the template, or go on to its next step.
  if (input.view === 'editing' && input.templateReady)
    return {
      key: `template-ready:${input.revision.id ?? 'unsaved'}`,
      title: 'Template ready',
      question: input.templateShown ? 'Continue once the template looks right.' : 'Look at the template before going on?',
      detail: [['Template', plural(input.revision.fieldCount, 'field')],
        ...input.recordScope ? [['Records', RECORD_SCOPE_WORDS[input.recordScope].perDocument] as const] : []],
      options: [
        ...viewTemplate(input).map((option) => ({ ...option, tone: 'positive' as const })),
        { action: 'continue', label: 'Continue', tone: input.templateShown ? 'positive' : 'secondary' },
        { ...notYet, label: 'Or describe a change to the template…' },
      ],
    }
  // A template made before the choice (imported, or suggested for several documents) still needs it before a run.
  if (input.view === 'editing' && input.recordScope === null) return scopeStep(input, 'template')
  return null
}

/** One record per document or many (Article or Catalog): before the first template (`first`), or for a template that
 *  has none yet. */
function scopeStep(input: GuideInput, when: 'first' | 'template'): StepCard {
  return {
    key: when === 'first' ? 'scope:first' : 'scope',
    title: 'One record or many?',
    question: RECORD_SCOPE_QUESTION,
    ...when === 'template' && input.view === 'editing' ? { detail: [['Template', plural(input.revision.fieldCount, 'field')]] as const } : {},
    options: [
      { action: 'scope:records', label: RECORD_SCOPE_WORDS.records.long, hint: RECORD_SCOPE_WORDS.records.hint, tone: 'secondary' },
      { action: 'scope:document', label: RECORD_SCOPE_WORDS.document.long, hint: RECORD_SCOPE_WORDS.document.hint, tone: 'secondary' },
      ...when === 'template' ? viewTemplate(input) : [],
    ],
  }
}

/** Why the chat offers to run again: how the last run ended, unless it finished, and whether the template changed since,
 *  said only once compared (`unknown`: another revision, not yet known to define another template). */
function rerunQuestion(status: ExtractionExecutionStatus, template: 'same' | 'changed' | 'unknown'): string {
  const ended = status === 'STOPPED' ? 'The last extraction was stopped' : status === 'FAILED' ? 'The last extraction failed'
    : status === 'PAUSED' ? 'The last extraction is paused' : null
  if (ended)
    return template === 'same' ? `${ended}. Run it again?`
      : template === 'changed' ? `${ended}, and the template changed since. Run it again?`
        : `${ended}, and it used another template revision. Run it again?`
  return template === 'changed' ? 'The template changed since the last run. Run the extraction again?'
    : 'The last run used another template revision. Run the extraction again?'
}

/** The latest run's controls while it can go on, else a run (again) of the schema and what a finished one left. */
function runStep(input: GuideInput): StepCard | null {
  const control = controlStep(input)
  if (control) return control
  // Before a schema is ready, or before its scope is chosen, its own steps lead; there is nothing to run yet.
  if (input.view !== 'editing' || !input.run || (!input.readOnly && input.recordScope === null)) return null
  const blocker = input.blocker ?? null
  const recovery = blockerOption(input, blocker)
  const latest = input.latest
  // The template the last run used is the current one: its revision, or another revision defining the same template.
  const sameTemplate = latest !== null && (latest.schemaRevisionId === input.revision.id || latest.sameTemplate === true)
  // Finished on this template: what is left to check, and a new run of it, stay here (no "Not yet": the chat is the
  // only place to re-run).
  if (latest && latest.status === 'COMPLETED' && sameTemplate) {
    const toCheck = latest.toCheck && !input.resultsShown ? latest.toCheck : 0
    return {
      key: `finished:${latest.extractionId}`,
      title: 'Extraction finished',
      question: toCheck ? `Review the ${plural(toCheck, 'value')} to check?` : undefined,
      detail: latest.progress ? [['Result', latest.progress]] : undefined,
      notice: blocker?.message ?? input.run.unavailableReason ?? undefined,
      options: [
        ...(input.resultsShown ? [] : [{ action: 'review', label: 'Open Results', tone: toCheck ? 'positive' : 'secondary' } as const]),
        { action: 'run', label: RERUN_LABEL, tone: 'secondary', disabled: !input.run.available || blocker !== null, description: runDescription(input, true) },
        ...recovery,
      ],
    }
  }
  const rerun = latest !== null
  const template = !latest || sameTemplate ? 'same' : latest.sameTemplate === false ? 'changed' : 'unknown'
  const run: StepOption = { action: 'run', label: rerun ? RERUN_LABEL : RUN_LABEL, tone: 'positive', disabled: !input.run.available || blocker !== null,
    description: runDescription(input, rerun) }
  // Another template than the last run's: look at it before running again, unless it is already in view.
  const look = template === 'same' ? [] : viewTemplate(input).map((option) => ({ ...option, tone: 'positive' as const }))
  return {
    // "Not yet" holds until another Extraction starts.
    key: `run:${latest?.extractionId ?? 'first'}`,
    title: rerun ? 'Run extraction again' : 'Run extraction',
    question: latest ? rerunQuestion(latest.status, template) : `Run the extraction on ${input.sourceDocumentName}?`,
    detail: [
      ['Template', `${input.revision.number !== null ? `revision ${input.revision.number} · ` : ''}${plural(input.revision.fieldCount, 'field')}`],
      ['Records', RECORD_SCOPE_WORDS[input.recordScope === 'records' ? 'records' : 'document'].perDocument],
    ],
    notice: blocker?.message ?? input.run.unavailableReason ?? undefined,
    options: look.length > 0 ? [...look, { ...run, tone: 'secondary' }, ...recovery, notYet] : [run, ...viewTemplate(input), ...recovery, notYet],
  }
}
