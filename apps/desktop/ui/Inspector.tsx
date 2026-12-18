import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { duplicateFieldKeys, enumerateFieldPaths, schemaDefinitionToTemplate, type SavedSchemaDefinition } from 'extraction/schema'
import type { BatchExtraction, BatchExtractionMember, LatestExtraction } from '../../studio/shared/batchExtraction.contract'
import type { ExtractionExecutionStatus } from '../../studio/shared/extraction.contract'
import type { ChatHistory } from '../../studio/shared/schemaChat.contract'
import { RailLayout, RailPanel, WorkflowCard, type RailView } from '../../studio/src/RailLayout'
import RailChat, { type RailChatProps } from '../../studio/src/RailChat'
import RegenerateDialog from '../../studio/src/RegenerateDialog'
import SchemaPanel from '../../studio/src/SchemaPanel'
import { templateRunBlocker, type SchemaEditorController, type SchemaEditorSnapshot } from '../../studio/src/currentSchemaRevision'
import ApproveSchemaDialog from '../../studio/src/projectContexts/ApproveSchemaDialog'
import type { SelectionChannel } from '../../studio/src/selectionChannel'
import { Button } from '../../studio/src/ui'
import { PlayGlyph, RegenerateTemplateGlyph, RerunExtractionGlyph, StopGlyph } from '../../studio/src/ui/icons'
import { useResultCorrections, type ResultCorrections } from '../../studio/src/useResultCorrections'
import { useSchemaChat, type SchemaChat } from '../../studio/src/useSchemaChat'
import type { Target } from '../src/connections.ts'
import type { Page } from '../src/reviews.ts'
import type { JobSummary } from '../src/workspace.ts'
import {
  desktopGenerateSchema,
  desktopPreviewWorkbook,
  desktopResultCorrectionsTransport,
  desktopSchemaChatTransport,
} from './desktopChat.ts'
import {
  renameDesktopExtractionSchema,
  stabiliseDesktopSchemaRevision,
  useDesktopSchemaRevision,
  type DesktopInvoke,
} from './desktopSchema.ts'
import { call } from './native.ts'
import {
  desktopImportedSchemaName,
  projectSummaryForTemplate,
  resolveSelectedProjectTemplate,
} from './Project.tsx'
import Review, { type DisplayedSnapshot, type Mark, type ReviewFlushHandle } from './Review.tsx'
import {
  destination,
  errorCodeOf,
  explainDesktopError,
  hasOpenJob,
  isCodexTargetUnavailable,
  jobControls,
  jobStatus,
  useSession,
  type DesktopExtractionSchemaSummary,
  type DesktopJobSummary,
  type DesktopSchemaRecord,
  type DesktopWorkspaceState,
} from './session.ts'

export type InspectorView = 'chat' | 'schema' | 'results' | 'history'

type WorkflowAction = {
  label: string
  icon?: ReactNode
  again?: boolean
  name: string
  tone: 'positive' | 'secondary' | 'danger'
  disabled: boolean
  reason: string | null
  run: () => void
}

const actionVariant = { positive: 'positive', secondary: 'secondary', danger: 'outline-danger' } as const
const ACTIVE_STATUSES: ReadonlySet<string> = new Set(['QUEUED', 'RUNNING', 'PAUSING', 'STOPPING'])
const FORBIDDEN_FIELD_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype', '_description'])

export type PinnedApprovalTarget = {
  extractionSchemaId: string | null
  revisionId: string
  reapproval: boolean
  pendingExtractionCount: number
  sourceJobRevisionId: string | null
}

/**
 * Guards `onMutated` callbacks from late save acknowledgements after unmount or after
 * the researcher already switched to another template.
 */
export function shouldSelectMutatedSchema(options: {
  mounted: boolean
  currentSelectedSchemaId: string | null
  mutatedSchemaId: string | null | undefined
}): boolean {
  const { mounted, currentSelectedSchemaId, mutatedSchemaId } = options
  if (!mounted || !mutatedSchemaId) return false
  return currentSelectedSchemaId === null || currentSelectedSchemaId === mutatedSchemaId
}

export function createPinnedApprovalTarget(options: {
  extractionSchemaId: string | null
  revisionId: string | null
  reapproval: boolean
  pendingExtractionCount: number
  sourceJobRevisionId?: string | null
}): PinnedApprovalTarget | null {
  const targetRevisionId = options.sourceJobRevisionId ?? options.revisionId
  if (!targetRevisionId) return null
  if (options.sourceJobRevisionId && options.revisionId && options.sourceJobRevisionId !== options.revisionId) {
    return null
  }
  return {
    extractionSchemaId: options.extractionSchemaId,
    revisionId: targetRevisionId,
    reapproval: options.reapproval,
    pendingExtractionCount: options.pendingExtractionCount,
    sourceJobRevisionId: options.sourceJobRevisionId ?? null,
  }
}

export function computeResultsReadOnly(
  shown: Pick<DesktopJobSummary, 'id'> | undefined,
  latestJob: Pick<DesktopJobSummary, 'id'> | undefined,
  historicalResultsReadOnly: boolean,
): boolean {
  return Boolean((shown && latestJob && shown.id !== latestJob.id) || historicalResultsReadOnly)
}

export function resolveCorrectionTarget(
  shown: Pick<DesktopJobSummary, 'id' | 'version'> | undefined,
  latestJob: Pick<DesktopJobSummary, 'id'> | undefined,
  historicalResultsReadOnly: boolean,
  displayedSnapshot?: DisplayedSnapshot | null,
): { extractionId: string; snapshotVersion: number } | null {
  if (!shown || shown.version <= 0) return null
  if (computeResultsReadOnly(shown, latestJob, historicalResultsReadOnly)) return null
  if (displayedSnapshot !== undefined) {
    if (
      displayedSnapshot === null
      || displayedSnapshot.failed
      || displayedSnapshot.jobId !== shown.id
      || displayedSnapshot.version !== shown.version
    ) {
      return null
    }
    return { extractionId: shown.id, snapshotVersion: displayedSnapshot.version }
  }
  return { extractionId: shown.id, snapshotVersion: shown.version }
}

/**
 * Selects strictly the active batch/pilot jobs matching `directory.ts`'s `runningBatch`
 * (`intent === 'RUN'` and `state === 'running' | 'queued'`, NEVER `PAUSING` jobs whose
 * intent is already `'PAUSE'`), scoped strictly to the leading active batch's `batchId`
 * (or the single leading job for legacy rows lacking `batchId`).
 */
export function stoppableActiveBatchJobs(jobs: readonly DesktopJobSummary[]): DesktopJobSummary[] {
  const active = jobs.filter(
    j =>
      (j.inputs.mode === 'batch' || j.inputs.mode === 'sample' || Boolean(j.inputs.batchId))
      && jobControls(j).canStop
      && j.intent === 'RUN'
      && (j.state === 'running' || j.state === 'queued'),
  )
  if (active.length === 0) return []
  const lead = active[0]!
  if (lead.inputs.batchId) {
    return active.filter(j => j.inputs.batchId === lead.inputs.batchId)
  }
  return [lead]
}

/**
 * Stops every unfinished job in the active batch/pilot. If one member transitioned to a terminal
 * state (`terminal_extraction`) between the last poll and Stop, ignores that error and continues
 * stopping all remaining jobs; surfaces any genuine non-terminal error after attempting every job.
 */
export async function stopActiveBatchJobs(
  jobs: readonly DesktopJobSummary[],
  stopJob: (id: string) => Promise<unknown>,
): Promise<void> {
  const runningBatchJobs = stoppableActiveBatchJobs(jobs)
  let firstError: unknown = null
  let hasError = false
  for (const batchJob of runningBatchJobs) {
    try {
      await stopJob(batchJob.id)
    } catch (reason) {
      if (errorCodeOf(reason) === 'terminal_extraction') continue
      if (!hasError) {
        hasError = true
        firstError = reason
      }
    }
  }
  if (hasError) throw firstError
}

/**
 * Generates or regenerates a Desktop template. Before regenerating an active draft
 * (`view === 'editing'`), flushes any pending debounced autosave (`schema.prepareUse()`) so
 * recently edited researcher-authored field notes are saved before the backend reads `baseRevisionId`.
 * After Clear template (`view === 'empty'`), skips `prepareUse()` and generates without a base revision.
 * Captures `expectedTarget` BEFORE awaiting `prepareUse()` so a provider change during autosave is rejected.
 */
export async function runDesktopSchemaGeneration(options: {
  schema: SchemaEditorController
  projectId: string
  sourceRevisionId: string
  instruction: string
  generateToken?: string
  expectedTarget?: Target
  getExpectedTarget?: () => Target | undefined
  operationId?: string
  invoke?: DesktopInvoke
}): Promise<{ hadSchema: boolean; createdSchemaId: string | null }> {
  const { schema, projectId, sourceRevisionId, instruction, generateToken, invoke = call } = options
  const capturedExpectedTarget = options.expectedTarget ?? options.getExpectedTarget?.()
  const snap = schema.snapshot()
  const hadSchema = snap.extractionSchemaId !== null
  const hasActiveDraft = snap.view === 'editing' && snap.draft !== null
  let baseExtractionSchemaId: string | undefined = snap.extractionSchemaId ?? undefined
  let baseRevisionId: string | undefined
  let baseRecordScope = snap.recordScope

  if (hadSchema && hasActiveDraft) {
    const prepared = await schema.prepareUse()
    baseExtractionSchemaId = prepared.extractionSchemaId
    baseRevisionId = prepared.schemaRevisionId
    baseRecordScope = prepared.recordScope
  }

  const operationId = options.operationId ?? crypto.randomUUID()
  await schema.generate(
    async (signal, declareSourceCoverage, declareFieldDescriptions) => {
      const generated = await desktopGenerateSchema(
        {
          projectId,
          sourceRevisionIds: [sourceRevisionId],
          instructions: instruction,
          extractionSchemaId: baseExtractionSchemaId,
          baseRevisionId,
          recordScope: baseRecordScope ?? schema.snapshot().recordScope,
          ...(generateToken ? { generateToken } : {}),
          ...(capturedExpectedTarget ? { expectedTarget: capturedExpectedTarget } : {}),
          operationId,
          signal,
        },
        invoke,
      )
      declareSourceCoverage(generated.sourceCoverage)
      declareFieldDescriptions(generated.fieldDescriptions)
      return generated.template
    },
    { cancel: () => invoke<void>('cancelOperation', { operationId }).catch(() => {}) },
  )

  return {
    hadSchema,
    createdSchemaId: !hadSchema ? schema.snapshot().extractionSchemaId : null,
  }
}

/**
 * Flushes a dirty, in-flight, or previously failed template autosave before Quit FREE drains
 * the writer. Rejects on unresolved conflict or persistent save failure so in-app Quit FREE
 * aborts and surfaces the error instead of silently losing edits.
 */
export async function flushDirtySchemaBeforeQuit(
  schema: Pick<SchemaEditorController, 'snapshot' | 'prepareUse' | 'flush'>,
): Promise<void> {
  const snap = schema.snapshot()
  if (snap.input != null) {
    throw new Error('Save or cancel your unfinished template edit first.')
  }
  if (snap.view !== 'editing' || snap.draft === null) return
  const status = snap.save?.status
  if (status === 'conflict') {
    throw new Error('Resolve the template conflict before quitting so your edits are not lost.')
  }
  if (status !== 'dirty' && status !== 'saving' && status !== 'error') return
  if (snap.useBlockedReason === null) {
    await schema.prepareUse()
  } else {
    await schema.flush()
  }
  const after = schema.snapshot()
  if (after.input != null) {
    throw new Error('Save or cancel your unfinished template edit first.')
  }
  const afterStatus = after.save?.status
  if (afterStatus === 'conflict') {
    throw new Error('Resolve the template conflict before quitting so your edits are not lost.')
  }
  if (afterStatus === 'dirty' || afterStatus === 'saving' || afterStatus === 'error') {
    const detail = afterStatus === 'error' && after.save && 'error' in after.save && after.save.error
      ? explainDesktopError(after.save.error)
      : 'Template changes could not be saved.'
    throw new Error(`Could not save your template edits before quitting: ${detail}`)
  }
}

/** Maximum message length accepted by Desktop's schemaChat / editSchema / proposeCorrections IPC contracts. */
export const DESKTOP_CHAT_MESSAGE_LIMIT = 12_000

export type InspectorNavLocation = {
  projectId: string
  documentId: string
  navGen: number
  view?: InspectorView
}

function schemaNeedsFlush(snap: SchemaEditorSnapshot): boolean {
  if (snap.input != null) return true
  const status = snap.save?.status
  return status === 'dirty' || status === 'saving' || status === 'conflict' || status === 'error'
}

/**
 * Flushes unsaved template edits, in-flight result-correction save batches, and queued/in-flight
 * persistent project-chat writes before quitting, restoring/switching archives, installing updates,
 * or navigating away. Loops until all three state machines settle clean together so edits made while
 * chat or corrections are flushing cannot slip past exit or navigation.
 */
export async function flushInspectorBeforeExit(
  schema: Pick<SchemaEditorController, 'snapshot' | 'prepareUse' | 'flush'>,
  chat?: Pick<SchemaChat, 'flush' | 'hasPending'> | null,
  corrections?: Pick<ResultCorrections, 'flush' | 'hasPending'> | null,
  review?: { flush?: () => Promise<void>; hasPending?: () => boolean } | null,
): Promise<void> {
  const MAX_PASSES = 5
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    await flushDirtySchemaBeforeQuit(schema)
    await review?.flush?.()
    await corrections?.flush?.()
    await chat?.flush?.()
    if (
      !schemaNeedsFlush(schema.snapshot())
      && !review?.hasPending?.()
      && !corrections?.hasPending?.()
      && !chat?.hasPending?.()
    ) {
      return
    }
  }
  throw new Error('Changes are still being edited or saved. Finish your edits before leaving.')
}

/** Returns why the active template cannot be generated/regenerated right now (enforces ADR 0038 scope choice). */
export function computeGenerateAvailability(options: {
  schemaSnap: SchemaEditorSnapshot
  hasSchemaTarget: boolean
  chatBusy: boolean
}): {
  disabled: boolean
  reason: string | null
} {
  const { schemaSnap, hasSchemaTarget, chatBusy } = options
  const reason = !hasSchemaTarget
    ? 'configure a model first'
    : schemaSnap.recordScope === null
      ? 'choose one record or many in the chat first'
      : schemaSnap.useBlockedReason ?? (chatBusy ? 'wait for the reply' : null)
  return { disabled: reason !== null, reason }
}

/** Validates that the active template draft is executable (mirrors backend `executableSchemaDefinition`). */
export function executableTemplateBlocker(
  schemaSnap: SchemaEditorSnapshot,
  action: 'approving' | 'running' = 'running',
): string | null {
  if (!schemaSnap.draft) return 'Create a template first.'
  if (schemaSnap.recordScope === null) {
    return action === 'approving'
      ? 'Choose one record or many before approving the template.'
      : 'Choose one record or many in the template header before running.'
  }
  const fields = enumerateFieldPaths(schemaSnap.draft.schemaNodes)
  if (!fields.some(({ node }) => node.children === undefined)) {
    return `Add at least one field before ${action} the template.`
  }
  if (fields.some(({ node }) => node.children !== undefined && node.children.length === 0)) {
    return `Add at least one field to each group before ${action} the template.`
  }
  const forbidden = fields.find(({ node }) => !node.id.trim() || FORBIDDEN_FIELD_KEYS.has(node.name))
  if (forbidden) {
    return `Rename reserved field "${forbidden.node.name}" before ${action} the template.`
  }
  if (duplicateFieldKeys(fields).length > 0) {
    return `Give each field a different name before ${action} the template.`
  }
  try {
    schemaDefinitionToTemplate({
      recordDescription: schemaSnap.draft.recordDescription,
      schemaNodes: schemaSnap.draft.schemaNodes,
      recordScope: schemaSnap.recordScope,
    })
  } catch {
    return `Check the field types, descriptions and names before ${action} the template.`
  }
  return null
}

/** Returns why the active template draft cannot be approved (mirrors backend executable-schema validation). */
export function approvalBlocker(schemaSnap: SchemaEditorSnapshot): string | null {
  const runBlocker = templateRunBlocker(schemaSnap)
  if (runBlocker) return runBlocker.message
  if (schemaSnap.save?.status === 'dirty' || schemaSnap.save?.status === 'saving') {
    return 'Wait for template changes to finish saving before approving.'
  }
  return executableTemplateBlocker(schemaSnap, 'approving')
}

/**
 * Computes Results-toolbar approval eligibility strictly scoped to the template revision
 * that produced the shown extraction, disabling approval when the template has an executable blocker.
 */
export function resultsApprovalState(options: {
  shown: Pick<DesktopJobSummary, 'state' | 'reviewed' | 'inputs'> | undefined
  activePage: Pick<Page, 'finalized'> | undefined
  schemaSnap: SchemaEditorSnapshot
  isApproved: boolean
  reapproval: boolean
  approveRevisionId: string | null
  readOnly: boolean
}): {
  canShow: boolean
  disabledReason: string | null
} {
  const { shown, activePage, schemaSnap, isApproved, reapproval, approveRevisionId, readOnly } = options
  if (!shown || readOnly || isApproved || !approveRevisionId) {
    return { canShow: false, disabledReason: null }
  }
  if (shown.inputs.schemaRevisionId !== approveRevisionId) {
    return { canShow: false, disabledReason: null }
  }
  const reviewedOnThisRevision =
    shown.state === 'complete' && (Boolean(shown.reviewed) || Boolean(activePage?.finalized))
  if (!reapproval && !reviewedOnThisRevision) {
    return { canShow: false, disabledReason: null }
  }
  return {
    canShow: true,
    disabledReason: approvalBlocker(schemaSnap),
  }
}

function toExecutionStatus(job: JobSummary): ExtractionExecutionStatus {
  const status = jobStatus(job)
  return status === 'INTERRUPTED' ? 'PAUSED' : status
}

/**
 * Computes extraction run availability for both WorkflowCard and RailChat.
 * While a chat edit proposal is pending, RailChat's `apply-run` ("Apply and extract again")
 * must stay enabled because `RailChat` calls `chat.apply()` synchronously before `run.start()`.
 */
export function computeRunAvailability(options: {
  schemaSnap: SchemaEditorSnapshot
  hasPendingProposal: boolean
  hasExtractTarget: boolean
  codexUnavailable: boolean
  openSourceJob: boolean
  savingForRun: boolean
  readOnly: boolean
  latestActive: boolean
}): {
  extractUnavailableReason: string | null
  railRunUnavailableReason: string | null
  restartUnavailableReason: string | null
  canRunFromChat: boolean
} {
  const {
    schemaSnap,
    hasPendingProposal,
    hasExtractTarget,
    codexUnavailable,
    openSourceJob,
    savingForRun,
    readOnly,
    latestActive,
  } = options
  const schemaReady = schemaSnap.view === 'editing'
  const schemaBlocker = templateRunBlocker(schemaSnap)
  const proposalOnlyBlocker = hasPendingProposal
    && schemaBlocker?.kind === 'busy'
    && schemaSnap.input === null
    && schemaSnap.historicalPreview === null
    && schemaSnap.previewingRevisionId === null
    && !schemaSnap.generating
    && schemaSnap.creatingFromRevisionId === null

  const execBlocker = schemaReady ? executableTemplateBlocker(schemaSnap, 'running') : null

  const baseReason = (
    blocker: ReturnType<typeof templateRunBlocker>,
    checkOpenJob: boolean,
    checkExecutable: boolean,
  ): string | null => !hasExtractTarget
    ? (codexUnavailable
      ? 'Install or repair Codex CLI in Configure models.'
      : 'Configure an extraction model first.')
    : blocker?.message
      ?? (checkOpenJob && openSourceJob ? 'Pause, resume, or stop the open extraction for this document first.' : null)
      ?? (!schemaReady ? 'Create a template first.' : null)
      ?? (checkExecutable ? execBlocker : null)
      ?? (savingForRun ? 'Saving template…' : null)

  const extractUnavailableReason = baseReason(schemaBlocker, true, true)
  const railRunUnavailableReason = baseReason(proposalOnlyBlocker ? null : schemaBlocker, true, !proposalOnlyBlocker)
  // Restart stops the halted extraction first, so an open job on this document does not block it —
  // but a missing/unavailable provider, read-only state, or non-executable/blocked template MUST disable restart.
  const restartUnavailableReason = readOnly ? 'Read-only view.' : baseReason(schemaBlocker, false, true)
  const canRunFromChat = !readOnly && !latestActive && railRunUnavailableReason === null
  return { extractUnavailableReason, railRunUnavailableReason, restartUnavailableReason, canRunFromChat }
}

/**
 * Excludes documents that currently have an unfinished extraction so pilot/trial selection
 * never collides with the queue's unique unfinished-source constraint and rolls back eligible documents.
 */
export function eligiblePilotDocuments(
  sources: readonly DesktopWorkspaceState['sources'][number][],
  jobs: readonly DesktopJobSummary[],
): Array<{ id: string; name: string }> {
  return sources
    .filter(s => !jobs.some(j => (j.inputs.sourceRevisionId === s.id || j.documentId === s.documentId) && !jobControls(j).terminal))
    .map(s => ({ id: s.documentId, name: s.name }))
}

/**
 * Projects Desktop workspace jobs into Studio's `ProjectGuideInput['latest']` and `batches`,
 * using persisted `job.reviewed` across all project documents and active page finalization for the open run.
 * When `selectedSchemaId` is set, completed trial/review rounds and latest extractions are strictly scoped
 * to revisions belonging to that template so template B's review guide never opens template A's trial.
 */
export function buildDesktopProjectGuide(options: {
  projectId: string
  sources: readonly DesktopWorkspaceState['sources'][number][]
  jobs: readonly DesktopJobSummary[]
  schemas: readonly DesktopSchemaRecord[]
  extractionSchemas?: readonly DesktopExtractionSchemaSummary[]
  selectedSchemaId?: string | null
  currentDocumentId: string
  shownJobId?: string
  activePage?: Pick<Page, 'finalized' | 'revision'>
}): {
  latest: { extractions: LatestExtraction[]; reviewed: LatestExtraction[]; newest: string[] }
  batches: BatchExtraction[]
} {
  const {
    projectId,
    sources,
    jobs,
    schemas,
    extractionSchemas = [],
    selectedSchemaId = null,
    currentDocumentId,
    shownJobId,
    activePage,
  } = options

  const selectedRevisionIds = selectedSchemaId
    ? new Set([
        ...schemas
          .filter(s => (s.extractionSchemaId ?? s.id) === selectedSchemaId)
          .map(s => s.id),
        ...extractionSchemas
          .filter(s => s.id === selectedSchemaId)
          .map(s => s.latestRevisionId)
          .filter((id): id is string => Boolean(id)),
      ])
    : null
  const matchesSelectedSchema = (job: DesktopJobSummary): boolean =>
    selectedSchemaId === null
    || (job.extractionSchemaId != null
      ? job.extractionSchemaId === selectedSchemaId
      : selectedRevisionIds !== null && selectedRevisionIds.has(job.inputs.schemaRevisionId))
  const scopedJobs = selectedSchemaId !== null ? jobs.filter(matchesSelectedSchema) : jobs

  const isJobFinalized = (job: DesktopJobSummary): boolean =>
    Boolean(job.reviewed)
    || (job.documentId === currentDocumentId && shownJobId === job.id && Boolean(activePage?.finalized))

  const feedbackVersionFor = (job: DesktopJobSummary): number =>
    job.documentId === currentDocumentId && shownJobId === job.id ? (activePage?.revision ?? 0) : 0

  const newestIds: string[] = []
  const extractions: LatestExtraction[] = []
  const reviewed: LatestExtraction[] = []

  for (const doc of sources) {
    const newest = scopedJobs.find(j => j.documentId === doc.documentId)
    if (newest) newestIds.push(newest.id)
    const completed = scopedJobs.find(j => j.documentId === doc.documentId && j.state === 'complete' && j.version > 0)
    if (!completed) continue
    const finalized = isJobFinalized(completed)
    const entry: LatestExtraction = {
      sourceDocumentId: doc.documentId,
      extractionId: completed.id,
      schemaRevisionId: completed.inputs.schemaRevisionId,
      sourceRepresentationRevisionId: completed.inputs.sourceRevisionId,
      batchExtractionId: null,
      createdAt: '1970-01-01T00:00:00.000Z',
      completed: true,
      review: finalized ? { snapshotVersion: completed.version, feedbackVersion: feedbackVersionFor(completed) } : null,
    }
    extractions.push(entry)
    if (entry.review) reviewed.push(entry)
  }

  // Group pilot (`sample`) and `batch` jobs into synthetic BatchExtraction rounds so RailChat
  // tracks trial progress and offers Stop batch extraction while a batch or pilot is running.
  // Historical/completed trials are strictly scoped to the selected template; an actively running
  // batch remains visible so Stop batch extraction stays available while the project queue is busy.
  const grouped = new Map<string, Array<DesktopJobSummary & { documentId: string }>>()
  for (const job of jobs) {
    if ((job.inputs.mode !== 'sample' && job.inputs.mode !== 'batch') || !job.documentId) continue
    const activelyRunning = job.intent === 'RUN' && (job.state === 'running' || job.state === 'queued')
    if (!matchesSelectedSchema(job) && !activelyRunning) continue
    const key = job.inputs.batchId
      ? `batch:${job.inputs.batchId}`
      : `job:${job.id}`
    let bucket = grouped.get(key)
    if (!bucket) {
      bucket = []
      grouped.set(key, bucket)
    }
    if (!bucket.some(existing => existing.documentId === job.documentId)) {
      bucket.push(job as DesktopJobSummary & { documentId: string })
    }
  }

  const batches: BatchExtraction[] = []
  for (const group of grouped.values()) {
    const head = group[0]!
    const revRow = schemas.find(s => s.id === head.inputs.schemaRevisionId)
    const extractionSchemaId = head.extractionSchemaId ?? revRow?.extractionSchemaId ?? head.inputs.schemaRevisionId
    const summary = extractionSchemas.find(s => s.id === extractionSchemaId)
    const members: BatchExtractionMember[] = group.map(job => {
      const finalized = job.version > 0 && isJobFinalized(job)
      return {
        extractionId: job.id,
        sourceDocumentId: job.documentId,
        sourceRepresentationRevisionId: job.inputs.sourceRevisionId,
        executionStatus: toExecutionStatus(job),
        completed: job.state === 'complete',
        reviewable: matchesSelectedSchema(job) && job.version > 0,
        missingCount: 0,
        currentReview: finalized
          ? {
              snapshotVersion: job.version,
              feedbackVersion: feedbackVersionFor(job),
              createdAt: '1970-01-01T00:00:00.000Z',
              schemaRevisionId: job.inputs.schemaRevisionId,
            }
          : null,
      }
    })
    const hasRunning = members.some(m => m.executionStatus === 'RUNNING')
    const hasQueued = members.some(m => m.executionStatus === 'QUEUED')
    batches.push({
      batchExtractionId: head.id,
      projectContextId: projectId,
      schemaRevisionId: head.inputs.schemaRevisionId,
      extractionSchemaId,
      extractionSchemaName: summary?.name ?? 'Extraction Template',
      schemaRevisionNumber: revRow?.revisionNumber ?? 1,
      strategy: head.inputs.strategy,
      executionStatus: hasRunning ? 'RUNNING' : hasQueued ? 'QUEUED' : 'COMPLETED',
      createdAt: revRow?.createdAt ?? '1970-01-01T00:00:00.000Z',
      trial: head.inputs.mode === 'sample',
      members,
    })
  }

  return { latest: { extractions, reviewed, newest: newestIds }, batches }
}

export function resolveOpenRevision(
  data: DesktopWorkspaceState,
  selectedExtractionSchemaId: string | null,
): {
  summary: DesktopExtractionSchemaSummary | null
  row: DesktopSchemaRecord | null
  initialRevision: Parameters<typeof useDesktopSchemaRevision>[0]['initialRevision']
} {
  const summaries = data.extractionSchemas ?? []
  let summary: DesktopExtractionSchemaSummary | null = null
  let row: DesktopSchemaRecord | null = null

  if (selectedExtractionSchemaId !== null) {
    summary = summaries.find(s => s.id === selectedExtractionSchemaId) ?? null
    if (summary?.latestRevisionId) {
      row = data.schemas.find(s => s.id === summary!.latestRevisionId) ?? null
    }
    if (!row) {
      const matching = data.schemas.filter(s => (s.extractionSchemaId ?? s.id) === selectedExtractionSchemaId)
      row = matching.at(-1) ?? null
    }
    // Never silently fall back to an unrelated template while a newly created/imported template awaits refresh.
    if (!row) return { summary, row: null, initialRevision: null }
  } else {
    summary = resolveSelectedProjectTemplate(summaries, null)
    if (summary?.latestRevisionId) {
      row = data.schemas.find(s => s.id === summary!.latestRevisionId) ?? null
    }
    if (!row) {
      row = data.schemas.at(-1) ?? null
    }
    if (!row) return { summary, row: null, initialRevision: null }
  }

  // When `state.schemas` omits `definition` (over byte budget), do NOT fabricate an empty
  // `schemaNodes: []` draft; return `initialRevision: null` so `useDesktopSchemaRevision`
  // fetches the full definition on-demand via `getSchemaRevision`.
  if (row.definition === undefined) {
    return { summary, row, initialRevision: null }
  }
  const def = row.definition as Partial<SavedSchemaDefinition>
  const extractionSchemaId = summary?.id ?? row.extractionSchemaId ?? row.id
  const revisionNumber = row.revisionNumber ?? summary?.latestRevisionNumber ?? (data.schemas.indexOf(row) + 1)
  const stabilisedAt = row.stabilisedAt
    ?? (row.approved ? (row.createdAt ?? '1970-01-01T00:00:00.000Z') : null)
    ?? summary?.latestStabilisedAt
    ?? null

  return {
    summary,
    row,
    initialRevision: {
      schemaRevisionId: row.id,
      extractionSchemaId,
      revisionNumber,
      recordDescription: typeof def?.recordDescription === 'string' ? def.recordDescription : '',
      recordScope: def?.recordScope === 'document' || def?.recordScope === 'records' ? def.recordScope : null,
      schemaNodes: Array.isArray(def?.schemaNodes) ? def.schemaNodes : [],
      stabilisedAt,
      sourceCoverage: row.sourceCoverage ?? null,
      name: summary?.name ?? null,
    },
  }
}

export type InspectorProps = {
  open: boolean
  onToggle: () => void
  projectId: string
  projectName: string
  source: DesktopWorkspaceState['sources'][number]
  /** Source revision currently displayed in the PDF viewer (pinned to the inspected extraction in Results). */
  activeSourceRevisionId?: string
  view: InspectorView
  onView: (view: InspectorView, jobId?: string) => void
  selectedSchemaId: string | null
  onSelectSchema: (extractionSchemaId: string | null) => void
  job?: DesktopJobSummary
  latestJob?: DesktopJobSummary
  selection: SelectionChannel
  mark: (m?: Mark) => void
  onAdmit: (
    mode: 'single' | 'sample' | 'batch',
    schemaRevisionId: string,
    sourceIds: readonly string[],
    origin?: InspectorNavLocation,
    extractToken?: string,
    expectedTarget?: Target,
  ) => Promise<string | undefined>
  onControl: (job: JobSummary, action: 'pause' | 'resume' | 'retry' | 'stop') => Promise<boolean | void>
  onOpenDocument: (documentId: string, jobId?: string) => void
  onOpenProject: () => void
  getNavLocation?: () => InspectorNavLocation
  registerBeforeExit?: (flush: (() => Promise<void>) | null) => void
  admitting?: boolean
  history: ReactNode
}

export default function Inspector({
  open,
  onToggle,
  projectId,
  projectName,
  source,
  activeSourceRevisionId,
  view,
  onView,
  selectedSchemaId,
  onSelectSchema,
  job,
  latestJob,
  selection,
  mark,
  onAdmit,
  onControl,
  onOpenDocument,
  onOpenProject,
  getNavLocation,
  registerBeforeExit,
  admitting = false,
  history,
}: InspectorProps) {
  const { data, connect, refresh } = useSession()
  const { summary: schemaSummary, row: schemaRow, initialRevision } = useMemo(
    () => resolveOpenRevision(data, selectedSchemaId),
    [data, selectedSchemaId],
  )
  const activeExtractionSchemaId = initialRevision?.extractionSchemaId
    ?? schemaSummary?.id
    ?? schemaRow?.extractionSchemaId
    ?? selectedSchemaId

  // Pin implicitly opened template immediately so autosave never silently jumps to another template.
  useEffect(() => {
    if (selectedSchemaId === null && activeExtractionSchemaId) {
      onSelectSchema(activeExtractionSchemaId)
    }
  }, [selectedSchemaId, activeExtractionSchemaId, onSelectSchema])

  const inspectorMountedRef = useRef(true)
  const viewRef = useRef(view)
  viewRef.current = view
  useEffect(() => {
    inspectorMountedRef.current = true
    return () => { inspectorMountedRef.current = false }
  }, [])
  const selectedSchemaIdRef = useRef(selectedSchemaId)
  selectedSchemaIdRef.current = selectedSchemaId

  const effectiveSourceRevisionId = activeSourceRevisionId ?? source.id

  const targetRevisionId = schemaRow?.id ?? schemaSummary?.latestRevisionId ?? null
  const targetRevisionNumber = schemaRow?.revisionNumber ?? schemaSummary?.latestRevisionNumber ?? null
  const targetSchemaName = schemaSummary?.name ?? null
  const targetStabilisedAt = schemaRow?.stabilisedAt
    ?? (schemaRow?.approved ? (schemaRow.createdAt ?? '1970-01-01T00:00:00.000Z') : null)
    ?? schemaSummary?.latestStabilisedAt
    ?? null

  const schema = useDesktopSchemaRevision({
    projectId,
    extractionSchemaId: activeExtractionSchemaId,
    targetRevisionId,
    targetRevisionNumber,
    targetSchemaName,
    targetStabilisedAt,
    allowSchemaSwitch: selectedSchemaId !== null,
    initialRevision,
    sourceRepresentationId: effectiveSourceRevisionId,
    onMutated: (rev) => {
      if (
        shouldSelectMutatedSchema({
          mounted: inspectorMountedRef.current,
          currentSelectedSchemaId: selectedSchemaIdRef.current,
          mutatedSchemaId: rev?.extractionSchemaId,
        })
      ) {
        onSelectSchema(rev!.extractionSchemaId)
      }
      refresh?.()
    },
  })
  const schemaSnap = useSyncExternalStore(schema.subscribe, schema.snapshot, schema.snapshot)
  const schemaHydration = useSyncExternalStore(schema.subscribe, schema.hydration, schema.hydration)
  const schemaHydrationIdle = schemaHydration.status === 'idle'
  const schemaReady = schemaHydrationIdle && schemaSnap.view === 'editing'

  const shown = job ?? latestJob
  const [readOnlyCutJobId, setReadOnlyCutJobId] = useState<string | null>(null)
  const historicalResultsReadOnly = Boolean(view === 'results' && shown && readOnlyCutJobId === shown.id)
  const readOnly = computeResultsReadOnly(shown, latestJob, historicalResultsReadOnly)
  const shownJobId = shown?.id
  const handleReviewReadOnlyChange = useCallback(
    (nextReadOnly: boolean) => {
      const currentId = shownJobId ?? null
      setReadOnlyCutJobId(current => (nextReadOnly ? currentId : current === currentId ? null : current))
    },
    [shownJobId],
  )

  const dataRef = useRef(data)
  useLayoutEffect(() => { dataRef.current = data })

  const latestJobRef = useRef(latestJob)
  useEffect(() => { latestJobRef.current = latestJob })

  const chatScope = useMemo(
    () => ({ projectContextId: projectId, sourceDocumentId: source.documentId, name: source.name }),
    [projectId, source.documentId, source.name],
  )

  const chatTransport = useMemo(
    () => desktopSchemaChatTransport({
      projectId,
      getCurrentSchema: () => {
        const snap = schema.snapshot()
        if (!snap.draft) return null
        return {
          recordDescription: snap.draft.recordDescription,
          schemaNodes: snap.draft.schemaNodes,
          recordScope: snap.recordScope,
        }
      },
      hasExtraction: () => !!latestJobRef.current,
      getChatTarget: () => destination(dataRef.current, 'chat'),
      getSchemaTarget: () => destination(dataRef.current, 'schema'),
    }),
    [projectId, schema],
  )

  const chat = useSchemaChat({
    schema,
    sourceRepresentationId: effectiveSourceRevisionId,
    scope: chatScope,
    transport: chatTransport,
    maxMessageLength: DESKTOP_CHAT_MESSAGE_LIMIT,
  })

  const [reviewRefreshKey, setReviewRefreshKey] = useState(0)
  const [activePage, setActivePage] = useState<Page | undefined>()
  const [displayedSnapshot, setDisplayedSnapshot] = useState<DisplayedSnapshot | null>(null)
  const shownVersion = shown?.version
  const latestJobId = latestJob?.id
  const correctionTarget = useMemo(
    () => resolveCorrectionTarget(
      shownJobId !== undefined && shownVersion !== undefined ? { id: shownJobId, version: shownVersion } : undefined,
      latestJobId !== undefined ? { id: latestJobId } : undefined,
      historicalResultsReadOnly,
      displayedSnapshot,
    ),
    [shownJobId, shownVersion, latestJobId, historicalResultsReadOnly, displayedSnapshot],
  )
  const correctionsTransport = useMemo(
    () => desktopResultCorrectionsTransport({
      projectId,
      getChatTarget: () => destination(dataRef.current, 'chat'),
      getSchemaTarget: () => destination(dataRef.current, 'schema'),
    }),
    [projectId],
  )
  const proposeTemplateChangeRef = useRef(chat.proposeTemplateChange)
  useEffect(() => { proposeTemplateChangeRef.current = chat.proposeTemplateChange })
  const onCorrectionsSaved = useCallback(() => {
    setReviewRefreshKey(k => k + 1)
    refresh?.()
  }, [refresh])
  const onCorrectionTemplateChange = useCallback((instruction: string, historyLog: ChatHistory, editToken?: string) => {
    void proposeTemplateChangeRef.current(instruction, historyLog, editToken)
  }, [])
  const corrections = useResultCorrections({
    target: correctionTarget,
    document: { sourceDocumentId: chatScope.sourceDocumentId, name: chatScope.name },
    say: chat.appendMessage,
    onSaved: onCorrectionsSaved,
    onTemplateChange: onCorrectionTemplateChange,
    transport: correctionsTransport,
  })
  const reviewFlushRef = useRef<ReviewFlushHandle | null>(null)
  const handleRegisterReviewFlush = useCallback((handle: ReviewFlushHandle | null) => {
    reviewFlushRef.current = handle
  }, [])
  const chatFlush = chat.flush
  const chatHasPending = chat.hasPending
  const correctionsFlush = corrections.flush
  const correctionsHasPending = corrections.hasPending
  useEffect(() => {
    if (!registerBeforeExit) return
    registerBeforeExit(() => flushInspectorBeforeExit(
      schema,
      { flush: chatFlush, hasPending: chatHasPending },
      { flush: correctionsFlush, hasPending: correctionsHasPending },
      {
        flush: () => reviewFlushRef.current?.flush() ?? Promise.resolve(),
        hasPending: () => reviewFlushRef.current?.hasPending() ?? false,
      },
    ))
    return () => registerBeforeExit(null)
  }, [registerBeforeExit, schema, chatFlush, chatHasPending, correctionsFlush, correctionsHasPending])

  const pendingCorrections = corrections.pending
  const proposed = useMemo(
    () => pendingCorrections && {
      key: pendingCorrections.request,
      extractionId: pendingCorrections.proposal.extractionId,
      changes: new Map(pendingCorrections.proposal.corrections.map(c => [c.valueId, c] as const)),
    },
    [pendingCorrections],
  )

  const handleViewChange = useCallback((nextView: RailView, targetJobId?: string) => {
    if (nextView !== 'schema') {
      const current = schema.snapshot()
      if (current.historicalPreview !== null || current.previewingRevisionId !== null) {
        schema.closeHistoricalPreview()
      }
    }
    if (nextView === 'chat' || nextView === 'schema' || nextView === 'results' || nextView === 'history') {
      onView(nextView, targetJobId)
    }
  }, [onView, schema])

  const handleToggle = useCallback(() => {
    if (open) {
      const current = schema.snapshot()
      if (current.historicalPreview !== null || current.previewingRevisionId !== null) {
        schema.closeHistoricalPreview()
      }
    }
    onToggle()
  }, [open, onToggle, schema])

  useEffect(() => {
    if (
      (!open || view !== 'schema') &&
      (schemaSnap.historicalPreview !== null || schemaSnap.previewingRevisionId !== null)
    ) {
      schema.closeHistoricalPreview()
    }
  }, [open, view, schemaSnap.historicalPreview, schemaSnap.previewingRevisionId, schema])

  const proposalRequest = pendingCorrections?.request ?? null
  const showProposal = useEffectEvent(() => {
    if (view !== 'results') handleViewChange('results')
  })
  useEffect(() => {
    if (proposalRequest !== null) showProposal()
  }, [proposalRequest])

  const [chatActionsSlot, setChatActionsSlot] = useState<HTMLDivElement | null>(null)
  const [headerSlot, setHeaderSlot] = useState<HTMLDivElement | null>(null)
  const [regenerating, setRegenerating] = useState<number | null>(null)
  const [approvingTarget, setApprovingTarget] = useState<PinnedApprovalTarget | null>(null)
  const [savingForRun, setSavingForRun] = useState(false)
  const savingForRunRef = useRef(false)
  const [controlling, setControlling] = useState(false)
  const [projectBusy, setProjectBusy] = useState(false)
  const [projectAdmittingCurrentDoc, setProjectAdmittingCurrentDoc] = useState(false)
  const [awaitingAdmittedJobId, setAwaitingAdmittedJobId] = useState<string | null>(null)
  useEffect(() => {
    setAwaitingAdmittedJobId(null)
  }, [source.documentId])
  useEffect(() => {
    if (!awaitingAdmittedJobId) return
    if (data.jobs.some(j => j.id === awaitingAdmittedJobId)) {
      setAwaitingAdmittedJobId(null)
      reviewFlushRef.current?.setLocked?.(false)
    }
  }, [awaitingAdmittedJobId, data.jobs])
  const [projectError, setProjectError] = useState<string | null>(null)
  const [reloadingConflict, setReloadingConflict] = useState(false)
  const [conflictReloadError, setConflictReloadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const previewWorkbook = useMemo(() => desktopPreviewWorkbook(), [])
  const chatTarget = destination(data, 'chat')
  const schemaTarget = destination(data, 'schema')
  const extractTarget = destination(data, 'extract')
  const latestControls = latestJob ? jobControls(latestJob) : null
  const latestActive = latestControls ? ACTIVE_STATUSES.has(latestControls.status) : false

  const openSourceJob = hasOpenJob(data.jobs, source.id)
  const templateExecBlocker = schemaReady ? executableTemplateBlocker(schemaSnap, 'running') : null
  const { extractUnavailableReason, railRunUnavailableReason, restartUnavailableReason, canRunFromChat } = computeRunAvailability({
    schemaSnap,
    hasPendingProposal: chat.proposalReview.pending !== null,
    hasExtractTarget: Boolean(extractTarget),
    codexUnavailable: isCodexTargetUnavailable(data, data.roles.extract),
    openSourceJob,
    savingForRun,
    readOnly,
    latestActive,
  })

  async function handleGenerate(instruction: string, generateToken?: string) {
    if (schema.hydration().status !== 'idle') return
    const initiatingSchemaTarget = destination(dataRef.current, 'schema')
    if (!initiatingSchemaTarget) {
      chat.appendMessage('Configure a model connection first to generate a template.')
      return
    }
    const snap = schema.snapshot()
    if (snap.recordScope === null) {
      setActionError('Choose whether each document is one record or many in the chat before generating a template.')
      return
    }
    setActionError(null)
    try {
      const { hadSchema, createdSchemaId } = await runDesktopSchemaGeneration({
        schema,
        projectId,
        sourceRevisionId: effectiveSourceRevisionId,
        instruction,
        expectedTarget: initiatingSchemaTarget,
        ...(generateToken ? { generateToken } : {}),
      })
      if (!hadSchema && createdSchemaId) {
        onSelectSchema(createdSchemaId)
        await renameDesktopExtractionSchema(createdSchemaId, desktopImportedSchemaName(source.name)).catch(() => {})
      }
      refresh?.()
    } catch (reason) {
      setActionError(explainDesktopError(reason))
    }
  }

  async function runSingleExtraction(extractToken?: string) {
    if (readOnly || latestActive || savingForRunRef.current || schema.hydration().status !== 'idle') return
    const initiatingExtractTarget = destination(dataRef.current, 'extract')
    if (!initiatingExtractTarget) {
      setActionError(
        isCodexTargetUnavailable(data, data.roles.extract)
          ? 'Install or repair Codex CLI in Configure models.'
          : 'Configure an extraction model first.',
      )
      return
    }
    if (hasOpenJob(data.jobs, source.id)) {
      setActionError('Pause, resume, or stop the open extraction for this document first.')
      return
    }
    const startNav = getNavLocation?.()
    const startView = viewRef.current
    let keepReviewLocked = false
    savingForRunRef.current = true
    setSavingForRun(true)
    reviewFlushRef.current?.setLocked?.(true)
    setActionError(null)
    try {
      // Flush any in-flight or failed manual Review save before admitting a new run that replaces this Review.
      await reviewFlushRef.current?.flush()
      const prepared = await schema.prepareUse()
      if (prepared.recordScope === null) {
        throw new Error('Choose one record or many in the template header before running.')
      }
      const admittedJobId = await onAdmit(
        'single',
        prepared.schemaRevisionId,
        [source.id],
        startNav,
        extractToken,
        initiatingExtractTarget,
      )
      if (admittedJobId && !data.jobs.some(j => j.id === admittedJobId)) {
        keepReviewLocked = true
        setAwaitingAdmittedJobId(admittedJobId)
      }
      if (admittedJobId && inspectorMountedRef.current && (getNavLocation || viewRef.current === startView)) {
        handleViewChange('results', admittedJobId)
      }
    } catch (reason) {
      setActionError(explainDesktopError(reason))
    } finally {
      if (!keepReviewLocked) reviewFlushRef.current?.setLocked?.(false)
      savingForRunRef.current = false
      setSavingForRun(false)
    }
  }

  async function startProjectExtractions(kind: 'pilot' | 'batch', documentIds: readonly string[], extractToken?: string) {
    if (readOnly || projectBusy || schema.hydration().status !== 'idle') return
    const initiatingExtractTarget = destination(dataRef.current, 'extract')
    if (!initiatingExtractTarget) {
      setProjectError('Configure an extraction model first.')
      return
    }
    const startNav = getNavLocation?.()
    const includesActiveDoc = documentIds.includes(source.documentId)
    let keepReviewLocked = false
    setProjectBusy(true)
    if (includesActiveDoc) {
      setProjectAdmittingCurrentDoc(true)
      reviewFlushRef.current?.setLocked?.(true)
    }
    setProjectError(null)
    try {
      // If this pilot/batch includes the currently open document, flush any pending/failed manual Review save first.
      if (includesActiveDoc) {
        await reviewFlushRef.current?.flush()
      }
      const prepared = await schema.prepareUse()
      if (prepared.recordScope === null) {
        throw new Error('Choose one record or many before starting extraction.')
      }
      const execErr = executableTemplateBlocker(schema.snapshot(), 'running')
      if (execErr) throw new Error(execErr)
      const sourceRevisionIds = documentIds
        .map(docId => data.sources.find(s => s.documentId === docId)?.id)
        .filter((id): id is string => Boolean(id))
      if (!sourceRevisionIds.length) throw new Error('Select at least one document.')
      const admittedJobId = await onAdmit(
        kind === 'pilot' ? 'sample' : 'batch',
        prepared.schemaRevisionId,
        sourceRevisionIds,
        startNav,
        extractToken,
        initiatingExtractTarget,
      )
      if (includesActiveDoc && admittedJobId && !data.jobs.some(j => j.id === admittedJobId)) {
        keepReviewLocked = true
        setAwaitingAdmittedJobId(admittedJobId)
      }
      refresh?.()
    } catch (reason) {
      setProjectError(explainDesktopError(reason))
    } finally {
      if (includesActiveDoc) {
        if (!keepReviewLocked) reviewFlushRef.current?.setLocked?.(false)
        setProjectAdmittingCurrentDoc(false)
      }
      setProjectBusy(false)
    }
  }

  async function stopProjectBatch() {
    if (projectBusy) return
    setProjectBusy(true)
    setProjectError(null)
    try {
      await stopActiveBatchJobs(data.jobs, id => call('control', { id, intent: 'STOP' }))
    } catch (reason) {
      setProjectError(explainDesktopError(reason))
    } finally {
      refresh?.()
      setProjectBusy(false)
    }
  }

  async function handleControl(targetJob: JobSummary, action: 'pause' | 'resume' | 'retry' | 'stop'): Promise<boolean | void> {
    if (controlling) return false
    setControlling(true)
    setActionError(null)
    try {
      return await onControl(targetJob, action)
    } catch (reason) {
      setActionError(explainDesktopError(reason))
      return false
    } finally {
      setControlling(false)
    }
  }

  async function handleClearDraft() {
    await schema.reset()
  }

  async function handleRenameSchema(name: string): Promise<string | null> {
    const id = schema.snapshot().extractionSchemaId
    if (!id) return 'No durable template is open.'
    try {
      await renameDesktopExtractionSchema(id, name)
      refresh?.()
      return null
    } catch (reason) {
      return explainDesktopError(reason)
    }
  }

  async function reloadConflict() {
    if (reloadingConflict) return
    setReloadingConflict(true)
    setConflictReloadError(null)
    try {
      await schema.reloadFromServer()
      refresh?.()
    } catch (reason) {
      setConflictReloadError(explainDesktopError(reason))
    } finally {
      setReloadingConflict(false)
    }
  }

  const generateAction: WorkflowAction | null = readOnly ? null
    : schemaSnap.generating
      ? {
          label: 'Stop generating',
          icon: <StopGlyph />,
          name: 'Stop the template generation',
          tone: 'danger',
          disabled: Boolean(schemaSnap.committingGeneration),
          reason: schemaSnap.committingGeneration ? 'Saving generated template…' : null,
          run: () => schema.cancelGeneration(),
        }
      : (() => {
          const { disabled, reason } = computeGenerateAvailability({
            schemaSnap,
            hasSchemaTarget: Boolean(schemaTarget),
            chatBusy: chat.asking !== null || chat.loading,
          })
          return schemaReady
            ? {
                label: 'Regenerate template',
                icon: <RegenerateTemplateGlyph />,
                again: true,
                name: 'Generate the template again from the document',
                tone: 'secondary',
                disabled,
                reason,
                run: () => setRegenerating(schemaSnap.replacementVersion),
              }
            : {
                label: 'Generate template',
                name: 'Generate the template from the document',
                tone: 'positive',
                disabled,
                reason,
                run: () => void handleGenerate(chat.instructions.text),
              }
        })()

  const runAction: WorkflowAction | null = readOnly || latestActive ? null : (() => {
    const reason = !schemaReady ? 'create the template first' : extractUnavailableReason
    return latestJob
      ? {
          label: 'Re-run extraction',
          icon: <RerunExtractionGlyph />,
          again: true,
          name: 'Extract this document again',
          tone: 'secondary',
          disabled: reason !== null,
          reason,
          run: () => void runSingleExtraction(),
        }
      : {
          label: 'Run extraction',
          icon: <PlayGlyph />,
          name: 'Extract this document',
          tone: schemaReady ? 'positive' : 'secondary',
          disabled: reason !== null,
          reason,
          run: () => void runSingleExtraction(),
        }
  })()

  const actions = [generateAction, runAction].filter((a): a is WorkflowAction => a !== null)

  const projectRecord = data.projects.find(p => p.id === projectId)
  const effectiveProjectSummary = useMemo(
    () => (projectRecord ? projectSummaryForTemplate(projectRecord.summary, data, schemaSummary) : null),
    [projectRecord, data, schemaSummary],
  )
  const isApproved = Boolean(schemaSnap.save?.acknowledged.stabilisedAt ?? schemaRow?.approved ?? schemaSummary?.latestStabilisedAt)
  const reapproval = Boolean(schemaSummary?.hasStabilisedRevision)

  const projectGuide: RailChatProps['project'] = useMemo(() => {
    if (!projectRecord || !effectiveProjectSummary) return null
    const { latest, batches } = buildDesktopProjectGuide({
      projectId,
      sources: data.sources,
      jobs: data.jobs,
      schemas: data.schemas,
      extractionSchemas: data.extractionSchemas,
      selectedSchemaId: activeExtractionSchemaId,
      currentDocumentId: source.documentId,
      shownJobId: shown?.id,
      activePage,
    })
    return {
      guide: {
        summary: { ...effectiveProjectSummary, lastActivityAt: '' },
        documents: eligiblePilotDocuments(data.sources, data.jobs),
        currentDocumentId: source.documentId,
        batches,
        latest,
        roundId: null,
        busy: projectBusy || approvingTarget !== null,
        error: projectError,
      },
      start: (kind, ids, extractToken) => void startProjectExtractions(kind, ids, extractToken),
      approve: () => {
        const snap = schema.snapshot()
        const blocker = approvalBlocker(snap)
        if (blocker) {
          setActionError(blocker)
          return
        }
        const pinned = createPinnedApprovalTarget({
          extractionSchemaId: activeExtractionSchemaId,
          revisionId: snap.extractableSchemaRevisionId ?? schemaRow?.id ?? schemaSummary?.latestRevisionId ?? null,
          reapproval,
          pendingExtractionCount: effectiveProjectSummary.pendingExtractionSourceDocumentCount,
        })
        if (!pinned) return
        setApprovingTarget(pinned)
      },
      stopBatch: () => void stopProjectBatch(),
      open: target => onOpenDocument(target.sourceDocumentId, target.extractionId),
      openProject: onOpenProject,
      id: projectId,
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectRecord, effectiveProjectSummary, data.sources, data.jobs, data.schemas, data.extractionSchemas, source.documentId, shown?.id, activePage?.finalized, activePage?.revision, projectBusy, approvingTarget, projectError, projectId, onOpenDocument, onOpenProject, activeExtractionSchemaId, schemaRow?.id, schemaSummary?.latestRevisionId, reapproval])

  const shownControls = shown ? jobControls(shown) : null
  const approveRevisionId = schemaSnap.extractableSchemaRevisionId
    ?? schemaRow?.id
    ?? schemaSummary?.latestRevisionId
    ?? null
  const effectiveSchemaName = schemaSnap.schemaName ?? schemaSummary?.name ?? null
  const latestProgress = latestJob
    ? `${latestJob.inputs.strategy === 'ARTICLE' ? 'Article' : 'Catalog'} · v${latestJob.version}`
    : null
  const resultsApproval = resultsApprovalState({
    shown,
    activePage,
    schemaSnap,
    isApproved,
    reapproval,
    approveRevisionId,
    readOnly,
  })
  const resultsControls = shown && shownControls && (
    shownControls.canPause || shownControls.canResume || shownControls.canStop || resultsApproval.canShow
  ) ? (
    <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line bg-surface-muted/50 px-3 py-1.5">
      {shownControls.canPause && (
        <Button size="sm" disabled={controlling} onClick={() => void handleControl(shown, 'pause')}>
          Pause
        </Button>
      )}
      {shownControls.canResume && (
        <Button size="sm" disabled={controlling} onClick={() => void handleControl(shown, 'resume')}>
          Resume
        </Button>
      )}
      {shownControls.canStop && (
        <Button size="sm" variant="outline-danger" disabled={controlling} onClick={() => void handleControl(shown, 'stop')}>
          Stop
        </Button>
      )}
      {resultsApproval.canShow && (
        <Button
          size="sm"
          variant="positive"
          disabled={resultsApproval.disabledReason !== null}
          title={resultsApproval.disabledReason ?? undefined}
          onClick={() => {
            if (!effectiveProjectSummary) return
            const pinned = createPinnedApprovalTarget({
              extractionSchemaId: activeExtractionSchemaId,
              revisionId: approveRevisionId,
              reapproval,
              pendingExtractionCount: effectiveProjectSummary.pendingExtractionSourceDocumentCount,
              sourceJobRevisionId: shown.inputs.schemaRevisionId,
            })
            if (pinned) setApprovingTarget(pinned)
          }}
        >
          {reapproval ? 'Re-approve template' : 'Approve template'}
        </Button>
      )}
    </div>
  ) : null

  return (
    <>
      <RailLayout
        open={open}
        onToggle={handleToggle}
        projectName={projectName}
        view={view}
        onBack={() => handleViewChange('chat')}
        onHistory={() => handleViewChange('history')}
        headerActions={() => view === 'chat'
          ? <div ref={setChatActionsSlot} className="flex shrink-0 items-center" />
          : <div ref={setHeaderSlot} role="group" aria-label="Results status" hidden={view !== 'results'} className="flex min-w-0 flex-1 items-center gap-1" />}
      >
        {view === 'chat' && (
          <WorkflowCard
            template={schemaReady ? { nodes: schemaSnap.draft!.schemaNodes, scope: schemaSnap.recordScope, approved: isApproved } : undefined}
            generating={schemaSnap.generating}
            shown={shown ? { executionStatus: jobStatus(shown), strategy: shown.inputs.strategy } : null}
            sourceDocumentName={source.name}
            resultCount={shown && activePage ? activePage.values.length : undefined}
            onView={handleViewChange}
            repeat={actions.some(a => a.again) && (
              <div role="group" aria-label="Do again" className="flex shrink-0 gap-1.5">
                {actions.filter(a => a.again).map(action => (
                  <span key={action.name} className="group relative">
                    <button
                      type="button"
                      aria-label={action.name}
                      aria-description={action.reason ?? undefined}
                      disabled={action.disabled}
                      onClick={action.run}
                      className="grid size-9 cursor-pointer place-items-center rounded-control border border-line-strong bg-surface text-ink shadow-control outline-none transition-colors hover:bg-surface-muted focus-visible:border-accent disabled:cursor-default disabled:opacity-60 [&>svg]:size-5"
                    >
                      {action.icon}
                    </button>
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute top-full right-0 z-20 mt-1.5 hidden w-max max-w-56 rounded-control bg-ink px-2 py-1 text-compact font-semibold text-white shadow-control group-hover:block group-has-focus-visible:block"
                    >
                      {action.label}
                      {action.reason && <span className="block font-normal opacity-80">Not now: {action.reason}</span>}
                    </span>
                  </span>
                ))}
              </div>
            )}
            actions={actions.filter(a => !a.again).map(action => (
              <Button
                key={action.name}
                variant={actionVariant[action.tone]}
                aria-label={action.name}
                title={action.reason ? `${action.name}: ${action.reason}` : action.name}
                disabled={action.disabled}
                onClick={action.run}
              >
                {action.icon}{action.label}
              </Button>
            ))}
          />
        )}

        {open && (!schemaTarget || !extractTarget) && (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-accent-ghost px-3 py-2" role="status">
            <p className="m-0 min-w-0 text-compact text-ink [overflow-wrap:anywhere]">
              {!extractTarget && !schemaTarget && !chatTarget
                ? 'Configure a model connection to generate templates, chat, and extract.'
                : !schemaTarget && chatTarget
                  ? 'Configure a model for template suggestions.'
                  : !schemaTarget
                    ? 'Configure a model for chat and template suggestions.'
                    : 'Configure an extraction model to run extractions.'}
            </p>
            <Button size="sm" onClick={connect}>Configure models</Button>
          </div>
        )}

        {open && actionError && (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-danger-soft px-3 py-2" role="alert">
            <p className="m-0 min-w-0 text-compact text-danger [overflow-wrap:anywhere]">{actionError}</p>
            <Button size="sm" onClick={() => setActionError(null)}>Dismiss</Button>
          </div>
        )}

        {open && view !== 'schema' && (
          schemaSnap.save?.status === 'conflict' ? (
            <div className="flex shrink-0 flex-col items-start gap-2 border-b border-line bg-danger-soft px-3 py-2.5" role="alert">
              <p className="m-0 max-w-full text-compact text-danger [overflow-wrap:anywhere]">
                The template changed elsewhere.
              </p>
              {conflictReloadError && (
                <p className="m-0 max-w-full text-compact text-danger [overflow-wrap:anywhere]">{conflictReloadError}</p>
              )}
              <Button variant="outline-danger" disabled={reloadingConflict} onClick={() => void reloadConflict()}>
                {reloadingConflict ? 'Reloading…' : 'Reload latest template'}
              </Button>
            </div>
          ) : schemaSnap.input !== null ? (
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-accent-ghost px-3 py-2" role="alert">
              <p className="m-0 min-w-0 text-compact text-ink [overflow-wrap:anywhere]">
                You have an unfinished template edit.
              </p>
              <Button onClick={() => handleViewChange('schema')}>Open edit</Button>
            </div>
          ) : (schemaSnap.historicalPreview !== null || schemaSnap.previewingRevisionId !== null) ? (
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-accent-ghost px-3 py-2" role="status">
              <p className="m-0 min-w-0 text-compact text-ink [overflow-wrap:anywhere]">
                Viewing an older template revision.
              </p>
              <Button onClick={() => schema.closeHistoricalPreview()}>Close preview</Button>
            </div>
          ) : null
        )}

        <RailPanel view="schema" active={view}>
          {schemaHydration.status === 'loading' ? (
            <div data-schema-hydration="loading" role="status" className="flex h-full min-h-0 flex-col items-center justify-center px-6 text-center">
              <p className="m-0 text-content font-semibold text-ink">Loading template…</p>
              <p className="mt-1.5 mb-0 max-w-[34ch] text-compact leading-snug text-ink-muted">
                Reading the selected template from the local archive.
              </p>
            </div>
          ) : schemaHydration.status === 'failed' ? (
            <div data-schema-hydration="failed" role="alert" className="flex h-full min-h-0 flex-col items-center justify-center gap-3 px-6 text-center">
              <p className="m-0 text-content font-semibold text-ink">Could not load template</p>
              <p className="m-0 max-w-[36ch] text-compact leading-snug text-danger [overflow-wrap:anywhere]">
                {schemaHydration.error}
              </p>
              <Button size="sm" onClick={schemaHydration.retry}>Retry</Button>
            </div>
          ) : (
            <SchemaPanel
              schema={schema}
              onGenerateInstructions={schemaTarget ? (instruction => void handleGenerate(instruction)) : undefined}
              onClearDraft={handleClearDraft}
              sourceDocumentName={source.name}
              sourceRepresentationId={effectiveSourceRevisionId}
              schemaName={effectiveSchemaName}
              onRenameSchema={handleRenameSchema}
              recordScope={{
                value: schemaSnap.recordScope,
                onChange: scope => schema.setRecordScope(scope),
                disabled: latestActive || savingForRun || schemaSnap.editingBlockedReason !== null,
              }}
              proposalReview={chat.proposalReview}
              revealed={chat.revealed}
              onRegenerate={schemaTarget && schemaSnap.recordScope !== null ? () => setRegenerating(schemaSnap.replacementVersion) : undefined}
              previewWorkbook={previewWorkbook}
            />
          )}
        </RailPanel>

        <RailPanel view="results" active={view}>
          {shown ? (
            <Review
              key={shown.id}
              job={shown}
              mark={mark}
              selection={selection}
              headerSlot={headerSlot}
              controls={resultsControls}
              proposed={readOnly ? null : proposed}
              visible={open && view === 'results'}
              locked={admitting || savingForRun || projectAdmittingCurrentDoc || Boolean(awaitingAdmittedJobId && !data.jobs.some(j => j.id === awaitingAdmittedJobId))}
              refreshKey={reviewRefreshKey}
              onPageChange={setActivePage}
              onDisplayedSnapshot={setDisplayedSnapshot}
              onReadOnlyChange={handleReviewReadOnlyChange}
              onRegisterFlush={handleRegisterReviewFlush}
              onFinalize={() => refresh?.()}
            />
          ) : (
            <div className="flex h-full min-h-0 flex-col items-center justify-center px-6 text-center">
              <p className="m-0 text-content font-semibold text-ink">No results yet</p>
              <p className="mt-1.5 mb-0 max-w-[34ch] text-compact leading-snug text-ink-muted">
                {schemaReady
                  ? 'Run extraction to apply the template across the source document.'
                  : 'Create a template in the chat first, then run extraction.'}
              </p>
              {!readOnly && schemaReady && (
                <p className="mt-1.5 mb-0 max-w-full text-compact font-semibold text-ink [overflow-wrap:anywhere]">
                  {extractUnavailableReason ?? 'The chat offers Run extraction as its next step.'}
                </p>
              )}
            </div>
          )}
        </RailPanel>

        <RailPanel view="history" active={view}>
          {history}
        </RailPanel>

        <RailChat
          actionsSlot={chatActionsSlot}
          chat={chat}
          schema={schema}
          sourceDocumentName={source.name}
          onGenerate={schemaHydrationIdle && !readOnly && schemaTarget ? ((instruction, generateToken) => void handleGenerate(instruction, generateToken)) : undefined}
          onRegenerate={schemaHydrationIdle && !readOnly && schemaTarget && schemaReady && schemaSnap.recordScope !== null ? () => setRegenerating(schemaSnap.replacementVersion) : undefined}
          recordScope={{
            value: schemaSnap.recordScope,
            onChange: scope => schema.setRecordScope(scope),
            disabled: latestActive || savingForRun || schemaSnap.editingBlockedReason !== null,
          }}
          run={schemaHydrationIdle && !readOnly ? {
            start: extractToken => void runSingleExtraction(extractToken),
            available: canRunFromChat,
            unavailableReason: railRunUnavailableReason,
            restartUnavailableReason,
          } : null}
          corrections={corrections}
          control={latestJob && !readOnly ? {
            busy: controlling,
            continueBlocked: null,
            continueDescription: 'Continue this extraction from its last checkpoint.',
            pauseDescription: 'Pause after the current request finishes.',
            command: action => handleControl(latestJob, action),
          } : null}
          latest={latestJob ? {
            extractionId: latestJob.id,
            schemaRevisionId: latestJob.inputs.schemaRevisionId,
            status: toExecutionStatus(latestJob),
            progress: latestProgress,
            toCheck: activePage && shown?.id === latestJob.id ? activePage.remaining : null,
          } : null}
          readOnly={readOnly}
          project={schemaHydrationIdle && !readOnly ? projectGuide : null}
          capabilities={{ correctionsGuideFutureRuns: false, projectWideExport: false }}
          executableBlocker={templateExecBlocker}
          resultsShown={open && view === 'results'}
          templateShown={open && view === 'schema'}
          onShowView={handleViewChange}
          mode={view === 'chat' ? 'full' : 'step'}
          maxMessageLength={DESKTOP_CHAT_MESSAGE_LIMIT}
        />

        {regenerating === schemaSnap.replacementVersion && schemaTarget && schemaReady && schemaSnap.recordScope !== null && (
          <RegenerateDialog
            instructions={chat.instructions}
            nodes={schemaSnap.draft!.schemaNodes}
            generating={schemaSnap.generating}
            error={chat.askError}
            onCancel={() => setRegenerating(null)}
            onRegenerate={instruction => void handleGenerate(instruction)}
          />
        )}
      </RailLayout>

      {approvingTarget && projectRecord && (
        <ApproveSchemaDialog
          projectContextId={projectId}
          schemaRevisionId={approvingTarget.revisionId}
          reapproval={approvingTarget.reapproval}
          pendingExtractionCount={approvingTarget.pendingExtractionCount}
          onStabilise={async () => {
            try {
              await stabiliseDesktopSchemaRevision(approvingTarget.revisionId)
            } catch (reason) {
              throw new Error(explainDesktopError(reason))
            }
          }}
          onApproved={() => {
            const approvedSchemaId = approvingTarget.extractionSchemaId
            setApprovingTarget(null)
            if (approvedSchemaId) onSelectSchema(approvedSchemaId)
            refresh?.()
          }}
          onDismiss={() => setApprovingTarget(null)}
        />
      )}
    </>
  )
}
