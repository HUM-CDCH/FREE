import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { batchExecutionStatus } from 'extraction/batch'
import { projectLatest } from '../../studio/src/projectContexts/batchExtractions'
import type { EvidenceLink } from 'extraction/durable-types'
import type { ParsedDocument, ParsedEvidenceAnchor } from 'extraction/parsed-document'
import { executableSchemaIssue, hasCalculation, schemaDefinitionToTemplate, strategyOf, type SavedSchemaDefinition } from 'extraction/schema'
import { activeSettings, supportsDeclaredCalculations } from 'extraction/extraction-method'
import type { BatchExtraction, BatchExtractionMember, LatestExtraction } from '../../studio/shared/batchExtraction.contract'
import type { ExtractionExecutionStatus } from '../../studio/shared/extraction.contract'
import { BatchApiContext, type ProjectExtractionsResponse } from '../../studio/src/batchApi'
import { createCellDrafts } from '../../studio/src/cellDrafts'
import { useDurableApi } from '../../studio/src/durableApi'
import type { PinnedExtractionSource } from '../../studio/src/durableExtractionApi'
import { durableRailModel, reviewState, statusLine, type ReviewEvidenceLink } from '../../studio/src/durableRailModel'
import { createDurableReader, useDurableReading, useKeyedController } from '../../studio/src/durableReader'
import { latestReviewedMenuItems, type SavedCorrectionLink, type SavedReviewCut } from '../../studio/src/durableReviewLinks'
import type { DocumentCompareRoute } from '../../studio/src/projectNavigation'
import ExtractionCompareView, { type CompareEvidenceContext, type CompareOpenRequest } from '../../studio/src/ExtractionCompareView'
import DocumentRail, { ReviewHistory } from '../../studio/src/DocumentRail'
import { createPinnedApprovalTarget, type PinnedApprovalTarget } from '../../studio/src/railWorkflow'
import type { RailView } from '../../studio/src/RailLayout'
import type { RailChatProps } from '../../studio/src/RailChat'
import type { CurrentResultSchema } from '../../studio/src/resultSchema'
import { templateRunBlocker, type SchemaEditorController, type SchemaEditorSnapshot } from '../../studio/src/currentSchemaRevision'
import ApproveSchemaDialog from '../../studio/src/projectContexts/ApproveSchemaDialog'
import type { SelectionChannel } from '../../studio/src/selectionChannel'
import { Button } from '../../studio/src/ui'
import type { ResultCorrections } from '../../studio/src/useResultCorrections'
import {
  shouldResetDisplayedResults,
  useDisplayedReview,
  useRailCompare,
  useRailCorrections,
  useRailViewChange,
  useSelectEvidence,
} from '../../studio/src/useRailReview'
import { useSchemaChat, type SchemaChat } from '../../studio/src/useSchemaChat'
import { useProjectExtractions } from '../../studio/src/useProjectBatches'
import type { Target } from '../src/connections.ts'
import type { Page } from '../src/reviews.ts'
import type { JobSummary } from '../src/workspace.ts'
import {
  collectExpectedCredentialGenerations,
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
  defaultTemplateHintsForProject,
  desktopImportedSchemaName,
  projectSummaryForTemplate,
  resolveSelectedProjectTemplate,
  templateFilter,
} from './Project.tsx'
import Review, {
  jobToExtractionAttempt,
  type DisplayedSnapshot,
  type ReviewFlushHandle,
} from './Review.tsx'
import {
  assignedReasoningTarget,
  extractionDestinationsLabel,
  assignedTarget,
  blockedReasoningDestinationReason,
  destination,
  explainDesktopError,
  extractDestinations,
  extractionModelBinding,
  hasOpenJob,
  isCodexTargetUnavailable,
  jobControls,
  jobStatus,
  jobTargetsMatchLive,
  isTargetRecoverable,
  formatConnectionIdentity,
  sourceFailureHelp,
  stopActiveBatchJobs,
  useSession,
  type DesktopExtractionSchemaSummary,
  type DesktopJobSummary,
  type DesktopSchemaRecord,
  type DesktopWorkspaceState,
} from './session.ts'
export { stopActiveBatchJobs, stoppableActiveBatchJobs } from './session.ts'

export type InspectorView = 'chat' | 'schema' | 'results' | 'history' | 'compare'

const ACTIVE_STATUSES: ReadonlySet<string> = new Set(['QUEUED', 'RUNNING', 'PAUSING', 'STOPPING'])

export { computeGenerateAvailability, createPinnedApprovalTarget, type PinnedApprovalTarget } from '../../studio/src/railWorkflow'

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
  // Only initialization needs to choose a template. An autosave of an
  // automatically opened template must not turn it into a saved preference.
  return currentSelectedSchemaId === null
}

export function resolveCorrectionTarget(
  shown: Pick<DesktopJobSummary, 'id' | 'version'> | undefined,
  historicalResultsReadOnly: boolean,
  displayedSnapshot?: DisplayedSnapshot | null,
): { extractionId: string; snapshotVersion: number } | null {
  if (!shown || shown.version <= 0 || historicalResultsReadOnly) return null
  if (displayedSnapshot !== undefined) {
    if (
      displayedSnapshot === null
      || displayedSnapshot.failed
      || displayedSnapshot.jobId !== shown.id
      || displayedSnapshot.version < 1 || displayedSnapshot.version > shown.version
      || (displayedSnapshot.version !== shown.version && !displayedSnapshot.pinnedCut)
    ) {
      return null
    }
    return { extractionId: shown.id, snapshotVersion: displayedSnapshot.version }
  }
  return { extractionId: shown.id, snapshotVersion: shown.version }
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
  expectedTarget?: Target | null
  getExpectedTarget?: () => Target | null | undefined
  expectedCredentialGenerations?: Record<string, number>
  getCredentialGenerations?: () => Readonly<Record<string, number>> | null | undefined
  operationId?: string
  invoke?: DesktopInvoke
}): Promise<{ hadSchema: boolean; createdSchemaId: string | null }> {
  const { schema, projectId, sourceRevisionId, instruction, generateToken, invoke = call } = options
  const capturedExpectedTarget = options.expectedTarget !== undefined
    ? options.expectedTarget
    : (options.getExpectedTarget ? (options.getExpectedTarget() ?? null) : undefined)
  const capturedExpectedCredentialGenerations = collectExpectedCredentialGenerations(
    [capturedExpectedTarget],
    options.expectedCredentialGenerations ?? options.getCredentialGenerations?.(),
  )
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
          ...(capturedExpectedTarget !== undefined ? { expectedTarget: capturedExpectedTarget } : {}),
          ...(capturedExpectedCredentialGenerations
            ? { expectedCredentialGenerations: capturedExpectedCredentialGenerations }
            : {}),
          operationId,
          signal,
        },
        invoke,
      )
      declareSourceCoverage(generated.sourceCoverage)
      declareFieldDescriptions(generated.fieldDescriptions)
      return generated.template
    },
    {
      cancel: () => invoke<void>('cancelOperation', { operationId }).catch(() => {}),
      workflowId: `suggestion:${operationId}`,
      discardRewrites: base => invoke<void>('deleteModelOperation', {
        projectId, sourceRevisionId, workflowId: `suggestion:${operationId}`, discardNoteRewritesFor: base,
      }),
    },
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
  const issue = executableSchemaIssue(schemaSnap.draft.schemaNodes, schemaSnap.recordScope)
  if (issue) return issue.message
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
  shown: Pick<DesktopJobSummary, 'version' | 'reviewedSchemaRevisionId' | 'resultSchemaRevisionId' | 'inputs'> | undefined
  activePage: Pick<Page, 'finalized'> & { snapshotVersion: number; schemaRevisionId: string } | undefined
  schemaSnap: SchemaEditorSnapshot
  isApproved: boolean
  reapproval: boolean
  approveRevisionId: string | null
  readOnly: boolean
}): { canShow: false; disabledReason: null } | { canShow: true; disabledReason: string | null; producingRevision: string } {
  const { shown, activePage, schemaSnap, isApproved, reapproval, approveRevisionId, readOnly } = options
  if (!shown || readOnly || isApproved || !approveRevisionId) {
    return { canShow: false, disabledReason: null }
  }
  const producingRevision = activePage?.schemaRevisionId ?? shown.reviewedSchemaRevisionId ?? shown.resultSchemaRevisionId ?? shown.inputs.schemaRevisionId
  if (producingRevision !== approveRevisionId) {
    return { canShow: false, disabledReason: null }
  }
  if (!reapproval && (shown.reviewedSchemaRevisionId !== approveRevisionId
    || (activePage && (!activePage.finalized || activePage.snapshotVersion !== shown.version)))) {
    return { canShow: false, disabledReason: null }
  }
  return {
    canShow: true,
    producingRevision,
    disabledReason: approvalBlocker(schemaSnap),
  }
}

/** Resume continues the adopted inputs even before their first publication.
 * A completed result belongs to the revision that actually produced it. */
export function chatRevisionFor(job: DesktopJobSummary): string {
  return jobControls(job).terminal ? job.resultSchemaRevisionId ?? job.inputs.schemaRevisionId : job.inputs.schemaRevisionId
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
function calculationBlocker(snap: SchemaEditorSnapshot, data: DesktopWorkspaceState): string | null {
  if (!snap.draft?.schemaNodes.some(hasCalculation)) return null
  const settings = activeSettings(data.extractionSettings ?? {}, 'ARTICLE')
  return snap.recordScope === 'document' && 'article' in settings && supportsDeclaredCalculations(settings.article)
    ? null
    : 'Calculations require one record per document with full context, plain rendering and semantic verification.'
}

function reasoningBlocker(data: DesktopWorkspaceState): string | null {
  switch (blockedReasoningDestinationReason(data)) {
    case 'codex': return 'Install or repair Codex CLI in Configure models for the reasoning model.'
    case 'session': return 'Restore the missing session key for the reasoning model in Configure models.'
    default: return null
  }
}

/** Re-read committed state while the Stop confirmation is open. An invalid
 * replacement must never discard the ability to resume the paused run. */
export function verifyRestart(
  fresh: DesktopWorkspaceState,
  expected: { binding: string; schema: SchemaEditorSnapshot; job: JobSummary; sourceId: string },
  current: SchemaEditorSnapshot,
) {
  if (!destination(fresh, 'extract') || reasoningBlocker(fresh) || extractionModelBinding(fresh) !== expected.binding) {
    throw new Error('connection_changed')
  }
  const revision = current.extractableSchemaRevisionId
  const head = fresh.extractionSchemas?.find(item => item.id === current.extractionSchemaId)
  if (!revision || revision !== expected.schema.extractableSchemaRevisionId || head?.latestRevisionId !== revision
      || current.draftVersion !== expected.schema.draftVersion || templateRunBlocker(current)
      || (current.save && current.save.status !== 'saved') || executableTemplateBlocker(current, 'running') || calculationBlocker(current, fresh)) {
    throw new Error('Check the current template before restarting. The extraction has not been stopped.')
  }
  // Reprocessing can replace the active PDF revision while the Stop dialog is open.
  // Its previous job stays in history and is still resumable.
  const source = fresh.sources.find(item => item.documentId === expected.job.documentId)
  if (source?.id !== expected.sourceId || source.reprocessing) {
    throw new Error('The document changed or is being reprocessed. Check it before restarting. The extraction has not been stopped.')
  }
  const live = fresh.jobs.find(item => item.id === expected.job.id)
  const latest = fresh.jobs.find(item => item.inputs.sourceRevisionId === expected.sourceId)
  if (!live || !jobControls(live).canResume || live.controlVersion !== expected.job.controlVersion
      || live.inputs.selectionId !== expected.job.inputs.selectionId
      || (latest && latest.id !== live.id && !jobControls(latest).terminal)) {
    throw new Error('The open extraction changed. Check its status before restarting.')
  }
}

const PREVIOUS_SOURCE_REASON = 'This extraction uses an earlier reading of the PDF. Open the document from the project to start a new extraction.'

export function computeRunAvailability(options: {
  schemaSnap: SchemaEditorSnapshot
  sourceRepresentationCurrent?: boolean
  hasPendingProposal: boolean
  hasExtractTarget: boolean
  reasoningUnavailable?: string | null
  calculationUnavailable?: string | null
  codexUnavailable: boolean
  openSourceJob: boolean
  blockedByOtherJob?: boolean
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
    : (options.sourceRepresentationCurrent === false ? PREVIOUS_SOURCE_REASON : null)
      ?? options.reasoningUnavailable ?? blocker?.message
      ?? (checkOpenJob && openSourceJob ? 'Pause, resume, or stop the open extraction for this document first.' : null)
      ?? (!schemaReady ? 'Create a template first.' : null)
      ?? (checkExecutable ? execBlocker ?? options.calculationUnavailable : null)
      ?? (savingForRun ? 'Saving template…' : null)

  const extractUnavailableReason = baseReason(schemaBlocker, true, true)
  const railRunUnavailableReason = baseReason(proposalOnlyBlocker ? null : schemaBlocker, true, !proposalOnlyBlocker)
  // Restart stops only the visible extraction. A different run may still block admission.
  const restartUnavailableReason = readOnly ? 'Read-only view.'
    : baseReason(schemaBlocker, Boolean(options.blockedByOtherJob), true)
      ?? (schemaSnap.save && schemaSnap.save.status !== 'saved' ? 'Wait for the template to finish saving.' : null)
  const canRunFromChat = !readOnly && !latestActive && railRunUnavailableReason === null
  return { extractUnavailableReason, railRunUnavailableReason, restartUnavailableReason, canRunFromChat }
}

/** A pilot is a batch. It can include a PDF already being processed in another run. */
export function eligiblePilotDocuments(
  sources: readonly DesktopWorkspaceState['sources'][number][],
): Array<{ id: string; name: string }> {
  return sources.map(s => ({ id: s.documentId, name: s.name }))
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
  activePage?: Pick<Page, 'finalized' | 'revision'> & { snapshotVersion: number }
  /** Real SQLite project extractions read via `listProjectExtractions` (preferred over synthetic fallback). */
  persisted?: ProjectExtractionsResponse | null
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
    persisted = null,
  } = options

  const matchesRevision = selectedSchemaId === null
    ? () => true
    : templateFilter(selectedSchemaId, schemas, extractionSchemas.find(s => s.id === selectedSchemaId)?.latestRevisionId ?? null)
  if (persisted) {
    const batches = persisted.batchExtractions.filter(batch => {
      const running = batch.executionStatus === 'QUEUED' || batch.executionStatus === 'RUNNING'
      return running || matchesRevision(batch.schemaRevisionId, batch.extractionSchemaId)
    })
    const scopedExtractions = persisted.latestExtractions.filter(entry =>
      matchesRevision(entry.schemaRevisionId),
    )
    const scopedReviewed = persisted.reviewedExtractions.filter(entry =>
      matchesRevision(entry.schemaRevisionId),
    )
    // Reflect an in-memory finalization on the open document immediately before the next IPC read lands.
    const liveReview = activePage?.finalized && shownJobId && activePage.snapshotVersion > 0
      ? { snapshotVersion: activePage.snapshotVersion, feedbackVersion: activePage.revision } : null
    const finalReviewed = liveReview && !scopedReviewed.some(r => r.extractionId === shownJobId)
      ? [
          ...scopedReviewed,
          ...scopedExtractions
            .filter(e => e.extractionId === shownJobId && e.sourceDocumentId === currentDocumentId)
            .map(e => ({ ...e, review: liveReview })),
        ]
      : scopedReviewed
    return {
      latest: projectLatest({ ...persisted, latestExtractions: scopedExtractions, reviewedExtractions: finalReviewed }),
      batches,
    }
  }
  const matchesSelectedSchema = (job: DesktopJobSummary) =>
    matchesRevision(job.inputs.schemaRevisionId, job.extractionSchemaId)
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
      schemaRevisionId: completed.resultSchemaRevisionId ?? completed.inputs.schemaRevisionId,
      sourceRepresentationRevisionId: completed.inputs.sourceRevisionId,
      batchExtractionId: completed.inputs.batchId ?? null,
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
    const inTemplate = job.batchTemplate
      ? matchesRevision(job.batchTemplate.schemaRevisionId, job.batchTemplate.extractionSchemaId) : matchesSelectedSchema(job)
    if (!inTemplate && !activelyRunning) continue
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
    const batchRevision = head.batchTemplate?.schemaRevisionId ?? head.resultSchemaRevisionId ?? head.inputs.schemaRevisionId
    const revRow = schemas.find(s => s.id === batchRevision)
    const extractionSchemaId = head.batchTemplate?.extractionSchemaId ?? head.extractionSchemaId ?? revRow?.extractionSchemaId ?? batchRevision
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
              schemaRevisionId: job.resultSchemaRevisionId ?? job.inputs.schemaRevisionId,
            }
          : null,
      }
    })
    batches.push({
      batchExtractionId: head.inputs.batchId ?? head.id,
      projectContextId: projectId,
      schemaRevisionId: batchRevision,
      extractionSchemaId,
      extractionSchemaName: summary?.name ?? 'Extraction Template',
      schemaRevisionNumber: revRow?.revisionNumber ?? 1,
      strategy: head.inputs.strategy,
      executionStatus: batchExecutionStatus(members),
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
  projectId?: string | null,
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
    summary = resolveSelectedProjectTemplate(summaries, null, defaultTemplateHintsForProject(data, projectId))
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

export { resolveShownCut, shouldResetDisplayedResults } from '../../studio/src/useRailReview'

export const PENDING_SELECTION_RESUME_HINT = 'Apply or discard staged input changes before resuming.'

export function isResumeBlockedByPendingSelection(state: { pendingSelection?: unknown } | null | undefined): boolean {
  return Boolean(state?.pendingSelection)
}

export type InspectorProps = {
  open: boolean
  onToggle: () => void
  projectId: string
  projectName: string
  source: DesktopWorkspaceState['sources'][number]
  /** Source revision currently displayed in the PDF viewer (pinned to the inspected extraction in Results). */
  activeSourceRevisionId?: string
  /** Current source revision's ParsedDocument (always aligned with `source.id`). */
  parsedDocument?: ParsedDocument | null
  /** Pinned historical ParsedDocument when viewing an extraction from an earlier source revision. */
  pinnedParsedDocument?: ParsedDocument | null
  view: InspectorView
  onView: (view: InspectorView, jobId?: string) => void
  selectedSchemaId: string | null
  onSelectSchema: (extractionSchemaId: string | null) => void
  job?: DesktopJobSummary
  latestJob?: DesktopJobSummary
  selection: SelectionChannel
  onSelectEvidence?: (anchor: ParsedEvidenceAnchor, link?: EvidenceLink) => void
  onCompareEvidence?: (
    anchorId: string,
    occurrenceIds?: readonly string[],
    link?: ReviewEvidenceLink,
    context?: CompareEvidenceContext,
  ) => void
  onPinnedDocument?: (extractionId: string, source: PinnedExtractionSource | null) => void
  linkedReviewCut?: SavedReviewCut
  onSelectHistoricalJob?: (extractionId: string, cut?: SavedReviewCut, onSelected?: () => void) => void
  onAdmit: (
    mode: 'single' | 'sample' | 'batch',
    schemaRevisionId: string,
    sourceIds: readonly string[],
    origin?: InspectorNavLocation,
    extractToken?: string,
    expectedTarget?: Target,
    expectedReasoningTarget?: Target | null,
    batchStrategy?: 'ARTICLE' | 'CATALOG',
    restart?: { extractionId: string; expectedVersion: number },
  ) => Promise<string | undefined>
  onControl: (job: JobSummary, action: 'pause' | 'resume' | 'resume-saved' | 'retry' | 'restart' | 'stop', replaceOnConfirm?: (fresh: DesktopWorkspaceState) => Promise<void>) => Promise<boolean | void>
  onPinRestartJob?: (jobId: string | null) => void
  onOpenDocument: NonNullable<RailChatProps['project']>['open']
  roundId?: string | null
  openingExtraction?: boolean
  pickDocuments?: () => void
  uploading?: boolean
  onOpenProject: () => void
  /** Optional Compare request supplied by route navigation (e.g. drilling down from Batch Compare). */
  initialCompare?: CompareOpenRequest | null
  onCompareChange?: (compare: DocumentCompareRoute) => void
  getNavLocation?: () => InspectorNavLocation
  registerBeforeExit?: (flush: (() => Promise<void>) | null) => void
  admitting?: boolean
  /** Optional fallback History slot when rendered in legacy hosts without DocumentHistory. */
  history?: ReactNode
}

export default function Inspector({
  open,
  onToggle,
  projectId,
  projectName,
  source,
  activeSourceRevisionId,
  parsedDocument = null,
  pinnedParsedDocument = null,
  view,
  onView,
  selectedSchemaId,
  onSelectSchema,
  job,
  latestJob,
  selection,
  onSelectEvidence,
  onCompareEvidence,
  onPinnedDocument,
  linkedReviewCut,
  onSelectHistoricalJob,
  onAdmit,
  onControl,
  onPinRestartJob,
  onOpenDocument,
  roundId = null,
  openingExtraction = false,
  pickDocuments,
  uploading,
  onOpenProject,
  initialCompare = null,
  onCompareChange,
  getNavLocation,
  registerBeforeExit,
  admitting = false,
  history,
}: InspectorProps) {
  const { data, connect, refresh } = useSession()
  const durableApi = useDurableApi()
  const batchApi = useContext(BatchApiContext)
  const [cellDrafts] = useState(createCellDrafts)
  const { summary: schemaSummary, row: schemaRow, initialRevision } = useMemo(
    () => resolveOpenRevision(data, selectedSchemaId, projectId),
    [data, selectedSchemaId, projectId],
  )
  const activeExtractionSchemaId = initialRevision?.extractionSchemaId
    ?? schemaSummary?.id
    ?? schemaRow?.extractionSchemaId
    ?? selectedSchemaId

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
  const switchingTemplate = !!activeExtractionSchemaId && schemaSnap.extractionSchemaId !== null
    && activeExtractionSchemaId !== schemaSnap.extractionSchemaId
  const schemaHydrationIdle = schemaHydration.status === 'idle' && !switchingTemplate
  const schemaReady = schemaHydrationIdle && schemaSnap.view === 'editing'

  const shown = job ?? latestJob
  const shownJobId = shown?.id
  const shownAttempt = useMemo(() => (shown ? jobToExtractionAttempt(shown) : null), [shown])
  const shownReader = useKeyedController(
    shownAttempt?.extractionId ?? null,
    () => createDurableReader(shownAttempt!, durableApi),
  )
  const shownReading = useDurableReading(shownReader)
  const shownPage = shownJobId && shownReading?.latestPage?.extractionId === shownJobId ? shownReading.latestPage : null
  const shownHasPendingSelection = isResumeBlockedByPendingSelection(shownReading?.state)

  const [cutNonce, setCutNonce] = useState(0)
  const [valueHistoryTarget, setValueHistoryTarget] = useState<{ extractionId: string; valueId: string; name: string } | null>(null)
  const activeInitialCut = linkedReviewCut ?? null
  // Open latest follows the selected template on the current reading. Other templates remain in History.
  const newerExtractionId = shown && latestJob && shown.id !== latestJob.id ? latestJob.id : null
  const { activeDisplayedCut, handleDisplayedCut, localHistoricalCutReadOnly, shownReadOnly: readOnly, resultsKey, shownCut,
    openingHistory, trackHistoryRead, historyVisit } = useDisplayedReview({
    extractionId: shownJobId ?? null, initialCut: activeInitialCut, readOnly: openingExtraction, nonce: cutNonce,
    onLive: next => {
      // "Show the latest results" drops the named cut from the current navigation target.
      if (next.snapshotVersion === shown?.version) onSelectHistoricalJob?.(next.extractionId)
    },
  })

  const dataRef = useRef(data)
  useLayoutEffect(() => { dataRef.current = data })

  const shownJobRef = useRef(shown)
  useLayoutEffect(() => { shownJobRef.current = shown })

  const chatScope = useMemo(
    () => ({ projectContextId: projectId, sourceDocumentId: source.documentId, name: source.name }),
    [projectId, source.documentId, source.name],
  )

  const chatTransport = useMemo(
    () => desktopSchemaChatTransport({
      projectId,
      recoverySourceRevisionId: effectiveSourceRevisionId,
      recoveryEnabled: schemaHydrationIdle && !readOnly && activeExtractionSchemaId === schemaSnap.extractionSchemaId,
      getCurrentSchema: () => {
        const snap = schema.snapshot()
        if (!snap.draft) return null
        return {
          recordDescription: snap.draft.recordDescription,
          schemaNodes: snap.draft.schemaNodes,
          recordScope: snap.recordScope,
        }
      },
      hasExtraction: () => !!shownJobRef.current,
      getChatTarget: () => assignedTarget(dataRef.current, 'chat'),
      getSchemaTarget: () => assignedTarget(dataRef.current, 'schema'),
      getExtractTarget: () => assignedTarget(dataRef.current, 'extract'),
      getReasoningTarget: () => assignedReasoningTarget(dataRef.current),
      getCredentialGenerations: () => dataRef.current.credentialGenerations,
    }),
    [projectId, schema, effectiveSourceRevisionId, schemaHydrationIdle, readOnly, activeExtractionSchemaId, schemaSnap.extractionSchemaId],
  )

  const chat = useSchemaChat({
    schema,
    sourceRepresentationId: effectiveSourceRevisionId,
    scope: chatScope,
    transport: chatTransport,
  })

  const [reviewRefreshKey, setReviewRefreshKey] = useState(0)
  const activePageSummary = useMemo(() => {
    if (!shownPage) return undefined
    return {
      finalized: reviewState(shownPage) === 'reviewed',
      schemaRevisionId: shownPage.schemaRevisionId,
      snapshotVersion: shownPage.snapshotVersion,
      revision: shownPage.feedbackVersion,
      remaining: shownPage.reviewCounts.toCheck,
      total: shownPage.total,
    }
  }, [shownPage])
  const displayedSnapshot: DisplayedSnapshot | null = activeDisplayedCut
    ? { jobId: activeDisplayedCut.extractionId, version: activeDisplayedCut.snapshotVersion, failed: false, pinnedCut: activeDisplayedCut.pinnedCut }
    : activeInitialCut === null && shownPage && shownJobId
      ? { jobId: shownJobId, version: shownPage.snapshotVersion, failed: Boolean(shownReading?.pageError) }
      : null
  const shownVersion = shown?.version
  const correctionTarget = useMemo(
    () => resolveCorrectionTarget(
      shownJobId !== undefined && shownVersion !== undefined ? { id: shownJobId, version: shownVersion } : undefined,
      readOnly,
      displayedSnapshot,
    ),
    [shownJobId, shownVersion, readOnly, displayedSnapshot],
  )
  const correctionsTransport = useMemo(
    () => desktopResultCorrectionsTransport({
      projectId,
      getChatTarget: () => assignedTarget(dataRef.current, 'chat'),
      getSchemaTarget: () => assignedTarget(dataRef.current, 'schema'),
      getCredentialGenerations: () => dataRef.current.credentialGenerations,
    }),
    [projectId],
  )
  const handleViewChange = useRailViewChange(schema, useCallback((nextView: RailView, targetJobId?: string) => {
    if (nextView !== 'evidence') onView(nextView, targetJobId)
  }, [onView]))
  const onCorrectionsSaved = useCallback(() => {
    setReviewRefreshKey(k => k + 1)
    void shownReader?.refresh({ forcePage: true })
    refresh?.()
  }, [refresh, shownReader])
  const { corrections, proposed } = useRailCorrections({
    chat, view, onView: handleViewChange, target: correctionTarget,
    document: { sourceDocumentId: chatScope.sourceDocumentId, name: chatScope.name },
    onSaved: onCorrectionsSaved,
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

  const {
    compareMounted, setCompareMounted, compareReturnView, compareRequest, openCompare, closeCompare, changedDocument,
  } = useRailCompare({
    sourceDocumentId: source.documentId, extractionId: shownJobId, view,
    // Returning with Back may restore another pair on the same document.
    onView: (next, id) => handleViewChange(next, view === 'compare' && next === 'results' ? shownJobId : id),
  })
  if (changedDocument) setValueHistoryTarget(null)

  const handleOpenExtraction = useCallback((extractionId: string, cut?: SavedReviewCut, onSelected?: () => void) => {
    // Change the view and selection only after the current editor has allowed navigation.
    const committed = () => {
      setValueHistoryTarget(null)
      // R27-1: Share Studio's reset predicate so returning to live results clears editable
      // intermediate snapshot overrides (`pinnedCut: true, historical: false`) in Desktop too.
      if (
        extractionId === shownJobId &&
        (Boolean(cut) ||
          shouldResetDisplayedResults({
            targetExtractionId: extractionId,
            shownExtractionId: shownJobId,
            requestedCut: cut,
            shownCut,
            localHistoricalCutReadOnly,
            activeDisplayedCut,
            latestSnapshotVersion: shownPage?.snapshotVersion ?? null,
          }))
      ) {
        setCutNonce(n => n + 1)
      }
      onSelected?.()
    }
    if (onSelectHistoricalJob) onSelectHistoricalJob(extractionId, cut, committed)
    else {
      committed()
      handleViewChange('results', extractionId)
    }
  }, [
    onSelectHistoricalJob,
    shownJobId,
    handleViewChange,
    shownCut,
    localHistoricalCutReadOnly,
    activeDisplayedCut,
    shownPage?.snapshotVersion,
  ])

  const latestReviewed = source.latestReviewed
  const reviewMenu = latestReviewedMenuItems(latestReviewed, source.id, handleOpenExtraction)

  const handleReviewField = useCallback((extractionId: string, valueId: string, cut?: SavedReviewCut, minCut?: SavedReviewCut) => {
    handleOpenExtraction(extractionId, cut, () =>
      selection.select(valueId, true, extractionId, undefined, {
        cut: cut ?? null,
        ...(minCut ? { minCut } : {}),
      }),
    )
  }, [handleOpenExtraction, selection])

  const handleOpenSavedCorrection = useCallback((correction: SavedCorrectionLink) => {
    handleReviewField(correction.extractionId, correction.valueId, {
      snapshotVersion: correction.snapshotVersion,
      feedbackVersion: correction.feedbackVersion,
    })
  }, [handleReviewField])

  const activeEvidenceDocument = shown && shown.inputs.sourceRevisionId !== source.id
    ? pinnedParsedDocument
    : parsedDocument

  const selectNativeEvidence = useSelectEvidence(open, activeEvidenceDocument, onSelectEvidence)

  const [approvingTarget, setApprovingTarget] = useState<PinnedApprovalTarget | null>(null)
  const [savingForRun, setSavingForRun] = useState(false)
  const savingForRunRef = useRef(false)
  const [controlling, setControlling] = useState(false)
  const [projectBusy, setProjectBusy] = useState(false)
  const [projectAdmittingCurrentDoc, setProjectAdmittingCurrentDoc] = useState(false)
  const [rerunOrigin, setRerunOrigin] = useState<{ previousId: string; targetId: string } | null>(null)
  const [awaitingAdmittedJobId, setAwaitingAdmittedJobId] = useState<string | null>(null)
  useEffect(() => {
    setRerunOrigin(null)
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
  const [actionError, setActionError] = useState<string | null>(null)

  const previewWorkbook = useMemo(() => desktopPreviewWorkbook(), [])
  const chatTarget = destination(data, 'chat')
  const schemaTarget = destination(data, 'schema')
  const extractTarget = destination(data, 'extract')
  const reasoningUnavailable = reasoningBlocker(data)
  const modelBinding = extractionModelBinding(data)
  const latestControls = latestJob ? jobControls(latestJob) : null
  const latestActive = latestControls ? ACTIVE_STATUSES.has(latestControls.status) : false

  const openSourceJob = hasOpenJob(data.jobs, source.id)
  const blockingJob = openSourceJob ? data.jobs.find(j => j.inputs.sourceRevisionId === source.id) : null
  const calculationUnavailable = schemaReady ? calculationBlocker(schemaSnap, data) : null
  const templateExecBlocker = schemaReady ? executableTemplateBlocker(schemaSnap, 'running') ?? calculationUnavailable : null
  const { extractUnavailableReason, railRunUnavailableReason, restartUnavailableReason, canRunFromChat } = computeRunAvailability({
    schemaSnap,
    sourceRepresentationCurrent: effectiveSourceRevisionId === source.id,
    hasPendingProposal: chat.proposalReview.pending !== null,
    hasExtractTarget: Boolean(extractTarget),
    reasoningUnavailable,
    calculationUnavailable,
    codexUnavailable: isCodexTargetUnavailable(data, data.roles.fields ?? data.roles.extract),
    openSourceJob,
    blockedByOtherJob: Boolean(blockingJob && blockingJob.id !== shownJobId),
    savingForRun,
    readOnly,
    latestActive,
  })

  async function handleGenerate(instruction: string, generateToken?: string) {
    if (switchingTemplate || schema.hydration().status !== 'idle') return
    const initiatingSchemaTarget = destination(dataRef.current, 'schema')
    if (!initiatingSchemaTarget) {
      chat.appendMessage('Configure a model connection first to generate a template.')
      return
    }
    const expectedSchemaTarget = assignedTarget(dataRef.current, 'schema')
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
        expectedTarget: expectedSchemaTarget,
        getCredentialGenerations: () => dataRef.current.credentialGenerations,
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

  async function runSingleExtraction(extractToken?: string, restart?: { extractionId: string; expectedVersion: number }) {
    if (effectiveSourceRevisionId !== source.id) {
      setActionError(PREVIOUS_SOURCE_REASON)
      return
    }
    // A restart targets the inspected run. Another batch of this template may
    // still be active. verifyRestart and admission check the latest job on the PDF.
    if (readOnly || switchingTemplate || (!restart && latestActive) || savingForRunRef.current || schema.hydration().status !== 'idle') return
    const { fields: initiatingExtractTarget, reasoning: initiatingReasoningTarget } = extractDestinations(dataRef.current)
    if (!initiatingExtractTarget) {
      setActionError(
        isCodexTargetUnavailable(data, data.roles.fields ?? data.roles.extract)
          ? 'Install or repair Codex CLI in Configure models.'
          : 'Configure an extraction model first.',
      )
      return
    }
    const blockedReasoning = reasoningBlocker(dataRef.current)
    if (blockedReasoning) {
      setActionError(blockedReasoning)
      return
    }
    if (!restart && hasOpenJob(data.jobs, source.id)) {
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
      if (!inspectorMountedRef.current || selectedSchemaIdRef.current !== selectedSchemaId) return
      if (prepared.recordScope === null) {
        throw new Error('Choose one record or many in the template header before running.')
      }
      if (restart && (prepared.schemaRevisionId !== schemaSnap.extractableSchemaRevisionId
          || schema.snapshot().draftVersion !== schemaSnap.draftVersion || restartable.current !== restart.extractionId)) {
        throw new Error('Review the current extraction and template before restarting.')
      }
      const admittedJobId = await onAdmit(
        'single',
        prepared.schemaRevisionId,
        [source.id],
        startNav,
        extractToken,
        initiatingExtractTarget,
        initiatingReasoningTarget ?? null,
        undefined,
        restart,
      )
      if (admittedJobId && !data.jobs.some(j => j.id === admittedJobId)) {
        keepReviewLocked = true
        setAwaitingAdmittedJobId(admittedJobId)
      }
      if (admittedJobId && inspectorMountedRef.current && (getNavLocation || viewRef.current === startView)) {
        // Compare with the extraction inspected at the click, even when another template ran more recently.
        setRerunOrigin(shown && shown.id !== admittedJobId && shown.version > 0 && shown.state !== 'failed'
          ? { previousId: shown.id, targetId: admittedJobId } : null)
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
    if (readOnly || switchingTemplate || projectBusy || schema.hydration().status !== 'idle') return
    const { fields: initiatingExtractTarget, reasoning: initiatingReasoningTarget } = extractDestinations(dataRef.current)
    if (!initiatingExtractTarget) {
      setProjectError('Configure an extraction model first.')
      return
    }
    const blockedReasoning = reasoningBlocker(dataRef.current)
    if (blockedReasoning) {
      setProjectError(blockedReasoning)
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
      if (!inspectorMountedRef.current || selectedSchemaIdRef.current !== selectedSchemaId) return
      if (prepared.recordScope === null) {
        throw new Error('Choose one record or many before starting extraction.')
      }
      const execErr = executableTemplateBlocker(schema.snapshot(), 'running')
      if (execErr) throw new Error(execErr)
      const sourceRevisionIds = documentIds.map(docId => {
        const revision = data.sources.find(s => s.documentId === docId)
        if (!revision) throw Error('stale_source')
        return revision.id
      })
      if (!sourceRevisionIds.length) throw new Error('Select at least one document.')
      const admittedJobId = await onAdmit(
        kind === 'pilot' ? 'sample' : 'batch',
        prepared.schemaRevisionId,
        sourceRevisionIds,
        startNav,
        extractToken,
        initiatingExtractTarget,
        initiatingReasoningTarget ?? null,
        strategyOf(prepared.recordScope),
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

  async function stopProjectBatch(batchId: string) {
    const target = roundId ?? effectiveProjectSummary?.runningBatch?.batchId
    if (readOnly || projectBusy || (target && batchId !== target)) return
    setProjectBusy(true)
    setProjectError(null)
    try {
      await stopActiveBatchJobs(data.jobs, id => call('control', { id, intent: 'STOP' }), batchId)
    } catch (reason) {
      setProjectError(explainDesktopError(reason))
    } finally {
      refresh?.()
      setProjectBusy(false)
    }
  }

  const restartable = useRef<string | null>(null)
  useLayoutEffect(() => {
    restartable.current = !readOnly && !shownHasPendingSelection && shownJobId ? shownJobId : null
    return () => { restartable.current = null }
  }, [readOnly, shownHasPendingSelection, shownJobId])

  async function restartWithTemplate(extractToken?: string) {
    if (!shown || shownHasPendingSelection || restartUnavailableReason || switchingTemplate || !schemaHydrationIdle) return
    const expected = { binding: modelBinding, schema: schemaSnap, job: shown, sourceId: source.id }
    onPinRestartJob?.(shown.id)
    try {
      await handleControl(shown, 'stop', async fresh => {
        if (!inspectorMountedRef.current || selectedSchemaIdRef.current !== selectedSchemaId ||
            schema.hydration().status !== 'idle' || restartable.current !== shown.id) {
          throw new Error('The active extraction or template changed. Check it before restarting.')
        }
        verifyRestart(fresh, expected, schema.snapshot())
        await runSingleExtraction(extractToken, { extractionId: shown.id, expectedVersion: shown.controlVersion })
      })
    } finally {
      onPinRestartJob?.(null)
    }
  }

  async function handleControl(
    targetJob: JobSummary,
    action: 'pause' | 'resume' | 'resume-saved' | 'retry' | 'restart' | 'stop',
    replaceOnConfirm?: (fresh: DesktopWorkspaceState) => Promise<void>,
  ): Promise<boolean | void> {
    if (controlling) return false
    if ((action === 'resume' || action === 'resume-saved' || action === 'retry' || action === 'restart') && shown?.id === targetJob.id && shownHasPendingSelection) {
      setActionError(PENDING_SELECTION_RESUME_HINT)
      return false
    }
    setControlling(true)
    setActionError(null)
    try {
      return await onControl(targetJob, action, replaceOnConfirm)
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

  const projectRecord = data.projects.find(p => p.id === projectId)
  const effectiveProjectSummary = useMemo(
    () => (projectRecord ? projectSummaryForTemplate(projectRecord.summary, data, schemaSummary) : null),
    [projectRecord, data, schemaSummary],
  )
  const isApproved = Boolean(schemaSnap.save?.acknowledged.stabilisedAt ?? schemaRow?.approved ?? schemaSummary?.latestStabilisedAt)
  const reapproval = Boolean(schemaSummary?.hasStabilisedRevision)

  const persistedBatchKey = useMemo(
    () => data.jobs.map(j => `${j.id}:${j.state}:${j.intent}:${j.version}:${j.reviewed ? 1 : 0}`).join('|'),
    [data.jobs],
  )
  const activePersistedBatches = useProjectExtractions({
    api: batchApi, projectContextId: openingExtraction ? null : projectId, revision: `${reviewRefreshKey}:${persistedBatchKey}`,
    summary: effectiveProjectSummary,
    runningBatch: Boolean(effectiveProjectSummary?.runningBatch),
    pinnedBatchId: roundId ?? effectiveProjectSummary?.runningBatch?.batchId,
    extractionSchemaId: activeExtractionSchemaId,
  })

  const projectGuide: RailChatProps['project'] = useMemo(() => {
    if (!projectRecord || !effectiveProjectSummary) return null
    // Like Studio, wait for the real project read on hosts with a Batch API.
    // The local adapter is only for hosts without project extraction reads.
    const { latest, batches } = batchApi && !activePersistedBatches
      ? { latest: null, batches: null }
      : buildDesktopProjectGuide({
          projectId,
          sources: data.sources,
          jobs: data.jobs,
          schemas: data.schemas,
          extractionSchemas: data.extractionSchemas,
          selectedSchemaId: activeExtractionSchemaId,
          currentDocumentId: source.documentId,
          shownJobId: shown?.id,
          activePage: activePageSummary,
          persisted: activePersistedBatches,
        })
    return {
      guide: {
        summary: { ...effectiveProjectSummary, lastActivityAt: projectRecord.createdAt ?? '' },
        documents: eligiblePilotDocuments(data.sources),
        currentDocumentId: source.documentId,
        batches,
        latest,
        roundId, uploading, extractionSchemaId: activeExtractionSchemaId,
        runningBatchId: effectiveProjectSummary.runningBatch?.batchId,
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
      stopBatch: batchId => void stopProjectBatch(batchId),
      open: onOpenDocument,
      pickDocuments,
      openProject: onOpenProject,
      id: projectId,
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectRecord, effectiveProjectSummary, readOnly, data.sources, data.jobs, data.schemas, data.extractionSchemas, source.documentId, shown?.id, activePageSummary, projectBusy, approvingTarget, projectError, projectId, onOpenDocument, onOpenProject, roundId, uploading, pickDocuments, activeExtractionSchemaId, schemaRow?.id, schemaSummary?.latestRevisionId, reapproval, activePersistedBatches, batchApi])

  const shownControls = shown ? jobControls(shown) : null
  const approveRevisionId = schemaSnap.extractableSchemaRevisionId
    ?? schemaRow?.id
    ?? schemaSummary?.latestRevisionId
    ?? null
  const effectiveSchemaName = schemaSnap.schemaName ?? schemaSummary?.name ?? null
  const currentResultSchema = useMemo<CurrentResultSchema | null>(() => {
    const revId = schemaSnap.save?.acknowledged.schemaRevisionId ?? schemaRow?.id ?? schemaSummary?.latestRevisionId ?? null
    if (!revId) return null
    const revNum = schemaSnap.save?.acknowledged.revisionNumber ?? schemaRow?.revisionNumber ?? schemaSummary?.latestRevisionNumber ?? 1
    return {
      schemaRevisionId: revId,
      extractionSchemaId: activeExtractionSchemaId ?? undefined,
      revisionNumber: revNum,
      recordScope: schemaSnap.recordScope,
      definition: schemaSnap.save?.status === 'saved' ? schemaSnap.draft : null,
    }
  }, [schemaSnap.save, schemaSnap.draft, schemaSnap.recordScope, schemaRow, schemaSummary, activeExtractionSchemaId])
  const shownModel = useMemo(() => shownPage ? durableRailModel(shownPage, null) : null, [shownPage])
  const shownStatusLine = shownReading?.state && shownModel && shownAttempt && shownPage
    ? statusLine(shownReading.state, shownModel, shownAttempt.strategy === 'ARTICLE', reviewState(shownPage) === 'reviewed')
    : null
  const shownProgress = shownStatusLine
    ? `${shownStatusLine.word} ${shownStatusLine.rest}`.trim()
    : shown
      ? `${shown.inputs.strategy === 'ARTICLE' ? 'Article' : 'Catalog'} · v${shown.version}`
      : null
  const previousExtractionId = rerunOrigin && rerunOrigin.targetId === latestJob?.id ? rerunOrigin.previousId : null
  const documentHistoryRefreshKey = useMemo(
    () => `${source.documentId}:${data.jobs
      .filter(j => j.documentId === source.documentId)
      .map(j => `${j.id}:${j.state}:${j.version}:${j.reviewed ? 1 : 0}`)
      .join('|')}:${reviewRefreshKey}`,
    [source.documentId, data.jobs, reviewRefreshKey],
  )
  const resultsApproval = resultsApprovalState({
    shown,
    activePage: activePageSummary,
    schemaSnap,
    isApproved,
    reapproval,
    approveRevisionId,
    readOnly,
  })
  const routes = extractDestinations(data)
  const restart = shown && !jobTargetsMatchLive(shown.inputs, routes.fields, routes.reasoning)
  const continueAction = shownControls?.status === 'FAILED' ? 'retry' : 'resume'
  const continueLabel = continueAction === 'retry' ? 'Retry' : 'Resume'
  const savedModels = shown && restart
    ? [shown.inputs.target, ...(shown.inputs.reasoningTarget ? [shown.inputs.reasoningTarget] : [])]
    : []
  const canResumeSaved = shown?.inputs.selectionId && typeof shown.controlVersion === 'number'
    && savedModels.every(target => isTargetRecoverable(data, target) && !isCodexTargetUnavailable(data, target))
  const shownSourceHelp = sourceFailureHelp(shown, source.id, source.info?.incompletePages)
  const resultsControls = !readOnly && shown && shownControls && (
    shownControls.canPause || shownControls.canResume || shownControls.canStop || resultsApproval.canShow
  ) ? (
    <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line bg-surface-muted/50 px-3 py-1.5">
      {shownControls.canPause && (
        <Button size="sm" disabled={controlling} onClick={() => void handleControl(shown, 'pause')}>
          Pause
        </Button>
      )}
      {shownControls.canResume && restart && (
        <>
          <p className="w-full break-words text-secondary">
            Saved models for this extraction only. {savedModels.map((target, index) => (
              <span className="block" key={index}>
                {index ? 'Reasoning' : 'Fields'} · {target.model} · {formatConnectionIdentity(target.id, data.connectionRecords)} · {target.provider} {target.baseUrl}
              </span>
            ))}
            {canResumeSaved ? 'Resume keeps completed work.' : 'Restore the saved connections to resume.'}
            {' '}Restarting discards progress and may incur new charges.
          </p>
          {canResumeSaved && (
            <Button size="sm" disabled={controlling || shownHasPendingSelection}
              title={shownHasPendingSelection ? PENDING_SELECTION_RESUME_HINT : undefined}
              onClick={() => void handleControl(shown, 'resume-saved')}>
              {continueLabel} with saved models
            </Button>
          )}
        </>
      )}
      {shownControls.canResume && (
        <p className="w-full break-words text-secondary">
          {restart ? 'Restart' : continueLabel} · {extractionDestinationsLabel(data)}
        </p>
      )}
      {shownControls.canResume && (
        <Button
          size="sm"
          disabled={controlling || shownHasPendingSelection || !routes.fields || !!reasoningUnavailable}
          title={shownHasPendingSelection ? PENDING_SELECTION_RESUME_HINT : reasoningUnavailable ?? undefined}
          onClick={() => void handleControl(shown, restart ? 'restart' : continueAction)}
        >
          {restart ? 'Restart with current models' : continueLabel}
        </Button>
      )}
      {shownControls.canStop && (
        <Button size="sm" variant="outline-danger" disabled={controlling} onClick={() => void handleControl(shown, 'stop')}>
          Stop
        </Button>
      )}
      {schemaHydrationIdle && resultsApproval.canShow && (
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
              sourceJobRevisionId: resultsApproval.producingRevision,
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
      <DocumentRail
        open={open}
        onToggle={onToggle}
        projectName={projectName}
        view={view}
        onView={handleViewChange}
        onCompare={openCompare}
        backTarget={view === 'compare' ? compareReturnView : 'chat'}
        onBack={() => view === 'compare' ? closeCompare() : handleViewChange('chat')}
        onHistory={() => handleViewChange('history', shown?.id)}
        onReload={refresh}
        explainError={explainDesktopError}
        workflow={{
          shown: shown ? { executionStatus: jobStatus(shown), strategy: shown.inputs.strategy } : null,
          resultCount: shown && activePageSummary ? activePageSummary.total : undefined,
          approved: isApproved,
          requiresRecordScope: true,
          runUnavailableReason: extractUnavailableReason,
        }}
        template={{
          schema, previewWorkbook,
          sourceDocumentName: source.name,
          sourceRepresentationId: effectiveSourceRevisionId,
          schemaName: effectiveSchemaName,
          onClearDraft: handleClearDraft,
          onRenameSchema: handleRenameSchema,
          recordScope: {
            value: schemaSnap.recordScope,
            onChange: scope => schema.setRecordScope(scope),
            disabled: latestActive || savingForRun || schemaSnap.editingBlockedReason !== null,
          },
        }}
        guidance={{
          chat, corrections, readOnly: readOnly || switchingTemplate,
          readOnlyReason: openingHistory ? 'Opening saved results…'
            : switchingTemplate ? 'Finish the previous template edit to continue in chat.' : undefined,
          recipients: {
            extraction: extractionDestinationsLabel(data),
            assistant: chatTarget
              ? `${formatConnectionIdentity(chatTarget.id, data.connectionRecords)} · ${chatTarget.model} (${chatTarget.provider})` : null,
            template: schemaTarget
              ? `${formatConnectionIdentity(schemaTarget.id, data.connectionRecords)} · ${schemaTarget.model} (${schemaTarget.provider})` : null,
          },
          onGenerate: schemaHydrationIdle && !readOnly && schemaTarget
            ? (instruction, generateToken) => void handleGenerate(instruction, generateToken) : undefined,
          run: schemaHydrationIdle && !readOnly ? {
            start: extractToken => void runSingleExtraction(extractToken),
            available: canRunFromChat,
            unavailableReason: railRunUnavailableReason,
            restartUnavailableReason: shownHasPendingSelection ? PENDING_SELECTION_RESUME_HINT : restartUnavailableReason,
            modelBinding,
            restart: token => void restartWithTemplate(token),
          } : null,
          control: shown && !readOnly ? {
            busy: controlling,
            continueBlocked: shownHasPendingSelection ? PENDING_SELECTION_RESUME_HINT
              : !jobTargetsMatchLive(shown.inputs, routes.fields, routes.reasoning)
                ? 'Open Results to choose saved models or restart with current models.'
                : null,
            continueDescription: shownSourceHelp?.detail ?? 'Continue this extraction from its last checkpoint.',
            pauseDescription: 'Pause after the current request finishes.',
            command: action => handleControl(shown, action),
          } : null,
          monitored: latestJob && { extractionId: latestJob.id, status: toExecutionStatus(latestJob) },
          latest: shown ? {
            extractionId: shown.id,
            target: { controlVersion: shown.controlVersion, selectionId: shown.inputs.selectionId, historyVisit },
            previousExtractionId: shown.id === latestJob?.id ? previousExtractionId : null,
            schemaRevisionId: chatRevisionFor(shown),
            status: toExecutionStatus(shown),
            progress: shownSourceHelp?.summary ?? shownProgress,
            toCheck: activePageSummary?.remaining ?? null,
          } : null,
          project: schemaHydrationIdle && !readOnly ? projectGuide : null,
          capabilities: { correctionsGuideFutureRuns: true, projectWideExport: true },
          executableBlocker: templateExecBlocker,
        }}
        alerts={<>
          {openingExtraction && <p role="status" className="border-b border-line px-3 py-2 text-compact">Opening extraction…</p>}
          {switchingTemplate && <p role="status" className="border-b border-line px-3 py-2 text-compact">
            Finish or cancel the open edit or proposal on {schemaSnap.schemaName ?? 'the previous template'} to switch to {targetSchemaName ?? 'the selected template'}.
            {chat.proposalReview.pending && <button type="button" className="ml-1 text-accent underline" onClick={chat.proposalReview.discard}>Discard proposal</button>}
          </p>}
          {open && blockingJob && blockingJob.id !== shownJobId && (
            <p className="m-0 border-b border-line px-3 py-2 text-compact text-ink" role="status">
              Another extraction is open for this PDF.{' '}
              <button type="button" className="text-accent underline" onClick={() => handleOpenExtraction(blockingJob.id)}>
                Open other extraction
              </button>
            </p>
          )}
          {open && [shown, latestJob].some(job => job && job.unknown > 0 && jobControls(job).canResume) && (
            <p className="m-0 border-b border-line px-3 py-2 text-compact text-danger" role="status">
              An earlier request may have been billed. Retrying may incur another charge.
            </p>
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
        </>}
        templatePlaceholder={schemaHydration.status === 'loading' ? (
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
        ) : null}
        resultsMenuItems={reviewMenu}
        results={shown ? ({ headerSlot, historySlot, nextReview }) => (
          <Review
            key={resultsKey}
            job={shown}
            projectId={projectId}
            reader={shownReader}
            drafts={cellDrafts}
            initialCut={activeInitialCut}
            cutNonce={cutNonce}
            parsedDocument={parsedDocument}
            documentRevisionId={source.id}
            currentIncompletePages={source.info?.incompletePages}
            currentSchema={currentResultSchema}
            onSchema={() => handleViewChange('schema')}
            controlled={shown.id === latestJob?.id}
            readOnly={false}
            selection={selection}
            headerSlot={headerSlot}
            historySlot={historySlot}
            historyShown={open && view === 'history'}
            controls={resultsControls}
            proposed={readOnly ? null : proposed}
            nextReview={nextReview}
            extractionSchemaId={activeExtractionSchemaId}
            visible={open}
            locked={admitting || savingForRun || projectAdmittingCurrentDoc || Boolean(awaitingAdmittedJobId && !data.jobs.some(j => j.id === awaitingAdmittedJobId))}
            refreshKey={reviewRefreshKey}
            onEvidence={selectNativeEvidence}
            onPinnedDocument={onPinnedDocument}
            onShowResults={read => {
              trackHistoryRead(read)
              handleViewChange('results', shown.id)
            }}
            onShowHistory={() => handleViewChange('history', shown?.id)}
            menuItems={reviewMenu}
            onOpenLatest={newerExtractionId ? () => handleOpenExtraction(newerExtractionId) : null}
            onValueHistory={(extractionId, valueId, name) => {
              setValueHistoryTarget({ extractionId, valueId, name })
              handleViewChange('history', shown?.id)
            }}
            onCompare={openCompare}
            onOpenSavedCorrection={handleOpenSavedCorrection}
            onDisplayedCut={handleDisplayedCut}
            onRegisterFlush={handleRegisterReviewFlush}
            onFinalize={() => refresh?.()}
          />
        ) : undefined}
        history={<>
          <ReviewHistory
            projectContextId={projectId}
            sourceDocumentId={source.documentId}
            visible={open && view === 'history'}
            refreshKey={documentHistoryRefreshKey}
            value={valueHistoryTarget}
            shown={shown ? { extractionId: shown.id, cut: shownCut } : null}
            currentSchemaRevision={currentResultSchema}
            onOpen={handleOpenExtraction}
            onCompare={openCompare}
            onBack={() => setValueHistoryTarget(null)}
          />
          {history}
        </>}
        compare={compareMounted ? compareHeaderSlot => (
          <ExtractionCompareView
            projectContextId={projectId}
            sourceDocumentId={source.documentId}
            sourceDocumentName={source.name}
            extractionSchemaId={activeExtractionSchemaId}
            currentSchema={currentResultSchema}
            shownExtractionId={shown?.id ?? null}
            shownCut={shownCut}
            request={initialCompare ?? compareRequest}
            onCompareChange={onCompareChange}
            headerSlot={compareHeaderSlot}
            onSelectEvidence={onCompareEvidence ?? selectNativeEvidence}
            onOpenTarget={(extractionId, cut) => {
              setCompareMounted(false)
              handleOpenExtraction(extractionId, cut)
            }}
            onReviewField={(extractionId, valueId, cut, minCut) => {
              setCompareMounted(false)
              handleReviewField(extractionId, valueId, cut, minCut)
            }}
            onClose={() => closeCompare()}
          />
        ) : undefined}
      />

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
