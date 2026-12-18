import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { EvidenceLink } from 'extraction/durable-types'
import type { ParsedDocument, ParsedEvidenceAnchor } from 'extraction/parsed-document'
import type { SavedSchemaDefinition } from 'extraction/schema'
import { RECORD_SCOPE_WORDS } from '../../studio/shared/recordScopeWords'
import type { BatchExtraction } from '../../studio/shared/batchExtraction.contract'
import { MAX_NAMED_INGESTIONS, type SourceIngestion } from '../../studio/shared/sourceDocumentIngestion.contract'
import type { BatchActionConfirmation } from '../../studio/src/batchApi'
import { BatchApiProvider } from '../../studio/src/BatchApiProvider'
import { ChatStep } from '../../studio/src/ChatStep'
import { DurableApiProvider } from '../../studio/src/DurableApiProvider'
import type { PinnedExtractionSource } from '../../studio/src/durableExtractionApi'
import type { ReviewEvidenceLink } from '../../studio/src/durableRailModel'
import { reviewDocumentRoute, type SavedReviewCut } from '../../studio/src/durableReviewLinks'
import type { CompareEvidenceContext } from '../../studio/src/ExtractionCompareView'
import { ProjectApiProvider } from '../../studio/src/ProjectApiProvider'
import { ProviderConfigApiProvider } from '../../studio/src/ProviderConfigApiProvider'
import type { NavigableRoute } from '../../studio/src/projectNavigation'
import { createSelectionChannel } from '../../studio/src/selectionChannel'
import { Button, ModalDialog, Panel, Toast } from '../../studio/src/ui'
import ProfileMenu from '../../studio/src/ui/ProfileMenu'
import type { CodexRuntimeSnapshot } from '../src/codex-runtime.ts'
import type { Target } from '../src/connections.ts'
import { parseHardwareReport, type HardwareReport } from '../src/hardware.ts'
import type { OcrModel } from '../src/models.ts'
import { sameCompatBaseUrl } from '../src/provider-url.ts'
import type { JobSummary } from '../src/workspace.ts'
import Archive, { type Status } from './Archive.tsx'
import Connections, { CodexProviderRuntimePanel } from './Connections.tsx'
import { createDesktopBatchApi, suggestionConsentIssue, type SchemaSuggestionConsent } from './desktopBatchApi.ts'
import { createDesktopDurableApi, readDesktopParsedDocument } from './desktopDurableApi.ts'
import { createDesktopProjectApi } from './desktopProjectApi.ts'
import {
  createDesktopProviderConfigApi,
  type ProviderDestinationChange,
} from './desktopProviderConfigApi.ts'
import Inspector, { type InspectorView } from './Inspector.tsx'
import Models, { ocrEngineOptions } from './Models.tsx'
import {
  ackQuitFlush,
  call,
  onDrop,
  onFlushBeforeQuit,
  pickPdfs,
  queueSourceIngestions,
  type SourceLayoutOption,
  type Ticket,
} from './native.ts'
import {
  canGoBack,
  canGoForward,
  createRouteHistory,
  currentRouteEntry,
  goBack,
  goForward,
  isLeavingDocumentRoute,
  pruneDeletedDocument,
  pruneDeletedProject,
  pushRoute,
  routeDocumentId,
  routeExtractionId,
  routeProjectId,
  routeProjectResource,
  type RouteHistoryState,
} from './navigation.ts'
import Pdf, { type EvidenceJumpRequest } from './Pdf.tsx'
import Project, {
  defaultTemplateHintsForProject,
  resolveSelectedProjectTemplate,
  type DefaultTemplateHints,
} from './Project.tsx'
import {
  Session,
  explain,
  explainDesktopError,
  extractDestinations,
  formatConnectionIdentity,
  hasOpenJob,
  jobControls,
  providers,
  sameTarget,
  useSession,
  type DesktopExtractionSchemaSummary,
  type DesktopJobSummary,
  type DesktopSchemaRecord,
  type DesktopWorkspaceState,
  type NamedConnectionRecord,
  type Work,
} from './session.ts'
import SetupWizard from './SetupWizard.tsx'
import Shell from './Shell.tsx'

type DialogProps = {
  title: string
  close: () => void
  children: ReactNode
  /** Locks Cancel, Escape, and backdrop dismissal while an irreversible IPC action is in flight. */
  locked?: boolean
  confirm?: { label: string; run: () => void; disabled?: boolean; danger?: boolean }
}

export function Dialog({ title, close, children, locked = false, confirm }: DialogProps) {
  const { busy, error, notice } = useSession()
  const dismissLocked = Boolean(busy) || locked
  const handleClose = () => {
    if (dismissLocked) return
    close()
  }
  const contents = <fieldset disabled={dismissLocked} className="min-w-0 space-y-4 text-secondary [overflow-wrap:anywhere]">
    {children}
    {confirm && <div className="flex flex-wrap justify-end gap-2">
      <Button disabled={dismissLocked} onClick={handleClose}>Cancel</Button>
      <Button type="submit" variant={confirm.danger ? 'danger' : 'positive'} disabled={dismissLocked || confirm.disabled}>{confirm.label}</Button>
    </div>}
  </fieldset>
  return <ModalDialog ariaLabel={title} onDismiss={handleClose} dismissDisabled={dismissLocked}
    className="m-auto w-[min(94vw,36rem)] overflow-hidden rounded-card border border-line bg-surface text-ink shadow-lift backdrop:bg-ink/55 backdrop:backdrop-blur-[2px]">
    <Panel className="max-h-[90dvh]"
      header={<>
        <h2 className="text-content font-semibold">{title}</h2>
        {!confirm && <Button disabled={dismissLocked} onClick={handleClose}>Close</Button>}
      </>}
      footer={(busy || error || notice) && <p className={`text-secondary ${error ? 'text-danger' : 'text-ink-muted'}`}
        role={error ? 'alert' : 'status'}>{busy || error || notice}</p>}>
      {confirm ? <form onSubmit={event => {
        event.preventDefault()
        if (!dismissLocked && !confirm.disabled && event.currentTarget.checkValidity()) confirm.run()
      }}>{contents}</form> : contents}
    </Panel>
  </ModalDialog>
}

export type Send = {
  target: Target
  reasoningTarget?: Target
  names: string[]
  description: string
  /** The template revision sent, as numbered in the template's own list, and its records per document. */
  schemaName?: string
  revision?: number; scope?: SavedSchemaDefinition['recordScope']
} & (
  | { kind: 'admit'; perform: (target: Target) => Promise<void> }
  | { kind: 'resume'; id: string; unknown: number; selectionId?: string; controlVersion?: number }
)

function distinctReasoningTarget(fields: Target | undefined, reasoning: Target | undefined): Target | undefined {
  return reasoning && (!fields || !sameTarget(fields, reasoning)) ? reasoning : undefined
}

export function isTargetRecoverable(workspace: DesktopWorkspaceState, jobTarget: Target): boolean {
  const { fields, reasoning } = extractDestinations(workspace)
  if (sameTarget(fields, jobTarget) || sameTarget(reasoning, jobTarget)) return true
  if (workspace.sessionMissing.includes(jobTarget.id)) return false
  if (workspace.connectionRecords?.length) {
    return workspace.connectionRecords.some(
      c =>
        c.state === 'active'
        && c.id === jobTarget.id
        && c.provider === jobTarget.provider
        && sameCompatBaseUrl(jobTarget.provider, c.baseUrl, jobTarget.baseUrl)
        && c.credential === jobTarget.credential,
    )
  }
  return workspace.connections.some(
    t => t.credential !== 'forgotten' && sameTarget(t, jobTarget),
  )
}

/**
 * Resolves the `(target, reasoningTarget)` pair forwarded to `admit` IPC.
 * Preserves an explicitly captured `expectedReasoningTargetOverride` (`Target` = distinct reasoning
 * captured at initiation, `null` = shared single-target captured at initiation) so dual-role
 * Inspector admissions never drop `reasoningTarget` and mid-save reasoning swaps fail closed.
 */
export function resolveAdmitTargets(
  workspace: DesktopWorkspaceState,
  expectedTargetOverride?: Target,
  expectedReasoningTargetOverride?: Target | null,
): { target: Target; reasoningTarget?: Target } {
  const { fields: liveFields, reasoning: liveReasoning } = extractDestinations(workspace)
  const target = expectedTargetOverride ?? liveFields
  if (!target) throw Error('connection_missing')
  const rawReasoning =
    expectedReasoningTargetOverride !== undefined
      ? (expectedReasoningTargetOverride ?? undefined)
      : liveReasoning
  const reasoningTarget = distinctReasoningTarget(target, rawReasoning)
  return reasoningTarget ? { target, reasoningTarget } : { target }
}

/**
 * True when a paused/interrupted job's pinned `fields` and `reasoning` targets match the currently
 * active extraction assignments (mirroring `workspace.ts:resume` dual-role consent verification).
 */
export function jobTargetsMatchLive(
  inputs: { target: Target; reasoningTarget?: Target },
  currentFields: Target | undefined,
  currentReasoning?: Target | undefined,
): boolean {
  if (!sameTarget(currentFields, inputs.target)) return false
  const jobReasoning = distinctReasoningTarget(inputs.target, inputs.reasoningTarget)
  const liveReasoning = distinctReasoningTarget(currentFields, currentReasoning)
  if (jobReasoning) {
    return sameTarget(liveReasoning ?? currentFields, jobReasoning)
  }
  return !liveReasoning
}

/**
 * Builds the Resume consent dialog payload for a paused/interrupted job, preferring pinned template
 * metadata returned on the job summary so superseded revisions (absent from head-only `state.schemas`)
 * retain their original revision number, record scope, description, and template name.
 */
export function buildResumeConsentSend(
  job: DesktopJobSummary,
  schemas: DesktopWorkspaceState['schemas'],
  extractionSchemas?: DesktopWorkspaceState['extractionSchemas'],
): Extract<Send, { kind: 'resume' }> {
  const jobSchema = schemas.find(s => s.id === job.inputs.schemaRevisionId)
  const sent = jobSchema?.definition as SavedSchemaDefinition | undefined
  const summary = extractionSchemas?.find(
    s => s.id === (job.extractionSchemaId ?? jobSchema?.extractionSchemaId),
  )
  const revision = (jobSchema ? (jobSchema.revisionNumber ?? schemas.indexOf(jobSchema) + 1) : undefined)
    ?? job.schemaRevisionNumber
    ?? undefined
  const scope = sent?.recordScope ?? job.schemaRecordScope ?? undefined
  const description = (typeof sent?.recordDescription === 'string' && sent.recordDescription.length > 0
    ? sent.recordDescription
    : undefined) ?? job.schemaRecordDescription ?? sent?.recordDescription ?? ''
  const schemaName = summary?.name ?? job.schemaName ?? undefined
  const reasoningTarget = distinctReasoningTarget(job.inputs.target, job.inputs.reasoningTarget)
  return {
    kind: 'resume',
    id: job.id,
    target: { ...job.inputs.target },
    ...(reasoningTarget ? { reasoningTarget: { ...reasoningTarget } } : {}),
    ...(job.inputs.selectionId ? { selectionId: job.inputs.selectionId } : {}),
    ...(typeof job.controlVersion === 'number' ? { controlVersion: job.controlVersion } : {}),
    unknown: job.unknown,
    names: [job.inputs.sourceName],
    schemaName,
    description,
    revision,
    scope,
  }
}

type BoardDialog =
  | Extract<Send, { kind: 'resume' }>
  | { kind: 'stop'; id: string; resolve?: (confirmed: boolean) => void; reject?: (reason: unknown) => void }
  | { kind: 'reprocess'; id: string; documentId: string; requestKey: string }
  | { kind: 'models' }

export { sameTarget } from './session.ts'

/**
 * Resume requires explicit confirmation ONLY when unknown provider outcomes risk a double charge
 * (`unknown > 0`), or when the current extraction target(s) changed or are missing relative to the job.
 */
export function needsResumeConsent(
  job: Pick<JobSummary, 'unknown' | 'inputs'>,
  current: Target | undefined,
  currentReasoning?: Target | undefined,
): boolean {
  return job.unknown > 0 || !jobTargetsMatchLive(job.inputs, current, currentReasoning)
}

export function workflowActionsState({
  schema, sourceId, jobs,
}: {
  schema?: DesktopWorkspaceState['schemas'][number]
  sourceId: string
  jobs: readonly JobSummary[]
}) {
  const open = hasOpenJob(jobs, sourceId)
  // P1 Web parity: single-doc and pilot runs are allowed before template approval.
  const canRun = !!schema && !open
  const rerun = canRun && jobs.some(j => j.inputs.sourceRevisionId === sourceId &&
    j.inputs.schemaRevisionId === schema?.id && j.state === 'complete')
  return {
    showCreate: !schema,
    showRun: canRun && !rerun,
    showRerun: rerun,
  }
}

export function batchJobForSource(sourceIds: readonly string[], jobIds: readonly string[], activeSourceId: string) {
  const index = sourceIds.indexOf(activeSourceId)
  return index >= 0 ? jobIds[index] : undefined
}

/**
 * Resolves the rail panel and selected job ID when switching Inspector views.
 * Preserves a freshly admitted `targetJobId` (or pending newly admitted job before refresh lands)
 * so re-running an extraction never snaps back to the previous render's stale `latestJobId`.
 */
export function resolveInspectorView(panel: InspectorView, jobId: string): InspectorView {
  return jobId && panel !== 'history' && panel !== 'compare' ? 'results' : panel
}

export function resolveViewSelection(
  next: InspectorView,
  context: {
    latestJobId?: string
    pendingAdmittedJobId?: string
    targetJobId?: string
  },
): { panel: InspectorView; jobId: string | undefined } {
  if (next === 'results') {
    const resolvedJobId = context.targetJobId ?? context.pendingAdmittedJobId ?? context.latestJobId
    return {
      panel: resolvedJobId ? 'chat' : 'results',
      jobId: resolvedJobId,
    }
  }
  if (next === 'history') {
    return { panel: next, jobId: context.targetJobId }
  }
  return { panel: next, jobId: undefined }
}

/**
 * Pins the active template ID once a project opens with templates so autosaving an edit
 * on an implicitly opened approved template never silently switches to another template.
 * Holds a newly created/imported `pendingCreatedSchemaId` until async workspace refresh includes it,
 * ignores recently deleted schema IDs while stale refresh data settles, and clears obsolete IDs
 * when refreshed summaries are empty (`[]`).
 */
export function pinSelectedTemplateId(
  currentSelectedSchemaId: string | null,
  extractionSchemas: DesktopWorkspaceState['extractionSchemas'],
  pendingCreatedSchemaId?: string | null,
  deletedSchemaIds?: ReadonlySet<string> | null,
  defaultHints?: DefaultTemplateHints | null,
): string | null {
  const summaries = (extractionSchemas ?? []).filter(
    item => !deletedSchemaIds?.has(item.id),
  )
  if (
    currentSelectedSchemaId !== null
    && pendingCreatedSchemaId === currentSelectedSchemaId
    && !deletedSchemaIds?.has(currentSelectedSchemaId)
  ) {
    return currentSelectedSchemaId
  }
  if (summaries.length === 0) return null
  if (currentSelectedSchemaId !== null && !deletedSchemaIds?.has(currentSelectedSchemaId)) {
    if (summaries.some(item => item.id === currentSelectedSchemaId)) {
      return currentSelectedSchemaId
    }
  }
  return resolveSelectedProjectTemplate(summaries, null, defaultHints)?.id ?? null
}

/**
 * Flushes any pending debounced template autosave before invoking the native `exit` IPC
 * so edits committed within the debounce window persist to SQLite before the writer drains.
 * If flushing fails or hits a conflict, aborts exit so the error can be surfaced without data loss.
 */
export async function quitWithFlush(
  flushBeforeExit: (() => Promise<void>) | null | undefined,
  exitCall: () => Promise<unknown>,
): Promise<void> {
  if (flushBeforeExit) {
    await flushBeforeExit()
  }
  await exitCall()
}

/**
 * Flushes unsaved template edits before leaving an open document (back to project page,
 * switching tabs, or switching projects). If flushing fails or hits a conflict, aborts
 * navigation so the researcher's draft stays mounted and the error can be surfaced.
 */
export async function navigateWithFlush(
  flushBeforeLeave: (() => Promise<void>) | null | undefined,
  navigate: () => void,
): Promise<boolean> {
  if (flushBeforeLeave) {
    await flushBeforeLeave()
  }
  navigate()
  return true
}

/**
 * Runs an application-level guarded navigation (e.g. "Open project page" or historical extraction
 * selection) with a monotonic sequence counter so reselecting the active tab or starting another
 * navigation before the flush resolves cancels the superseded navigation cleanly.
 */
export async function runGuardedNavigation(options: {
  seqRef: { current: number }
  flushBeforeLeave: (() => Promise<void>) | null | undefined
  navigate: () => void
}): Promise<boolean> {
  const { seqRef, flushBeforeLeave, navigate } = options
  const seq = ++seqRef.current
  if (flushBeforeLeave) {
    await flushBeforeLeave()
  }
  if (seqRef.current !== seq) return false
  navigate()
  return true
}

/**
 * Resolves the source revision shown in the PDF viewer and read by the docked Q&A assistant:
 * when viewing Results on an extraction, uses that extraction's pinned `sourceRevisionId`;
 * otherwise uses the document's current source revision.
 */
export function resolveDisplayedSourceRevisionId(
  view: InspectorView,
  source: Pick<DesktopWorkspaceState['sources'][number], 'id'> | undefined,
  job: Pick<JobSummary, 'inputs'> | undefined,
): string | undefined {
  return view === 'results' && job ? job.inputs.sourceRevisionId : source?.id
}

export type ViewerSourceResolution = {
  pdfId: string | undefined
  parsedDocument: ParsedDocument | null
  markdown: string | null
  historicalBanner: string | null
}

/**
 * Resolves the exact PDF revision, ParsedDocument, and Markdown shown in the document pane.
 * Never substitutes the current source revision's ParsedDocument/Markdown when viewing an
 * extraction or Compare evidence jump that belongs to a historical source revision.
 */
export function resolveViewerSource(input: {
  view: InspectorView
  currentSourceId: string | undefined
  displayedPdfId: string | undefined
  shownJobId: string | undefined
  baseSource: { id: string; source: PinnedExtractionSource | null } | null
  pinnedSource: { extractionId: string; source: PinnedExtractionSource } | null
  compareSource: { extractionId: string; sourceRevisionId: string | null; source: PinnedExtractionSource } | null
}): ViewerSourceResolution {
  const { view, currentSourceId, displayedPdfId, shownJobId, baseSource, pinnedSource, compareSource } = input
  if (view === 'compare' && compareSource) {
    const isHistorical = Boolean(compareSource.sourceRevisionId && currentSourceId && compareSource.sourceRevisionId !== currentSourceId)
    return {
      pdfId: compareSource.sourceRevisionId ?? currentSourceId,
      parsedDocument: compareSource.source.document,
      markdown: compareSource.source.markdown,
      historicalBanner: isHistorical ? 'Showing the source revision saved with this compared extraction.' : null,
    }
  }
  if (view === 'results' && displayedPdfId && currentSourceId && displayedPdfId !== currentSourceId) {
    const matchedPinned = pinnedSource && pinnedSource.extractionId === shownJobId ? pinnedSource.source : null
    return {
      pdfId: displayedPdfId,
      parsedDocument: matchedPinned?.document ?? null,
      markdown: matchedPinned?.markdown ?? null,
      historicalBanner: matchedPinned ? 'Showing the source revision saved with this extraction.' : null,
    }
  }
  const matchedBase = baseSource && currentSourceId && baseSource.id === currentSourceId ? baseSource.source : null
  return {
    pdfId: displayedPdfId,
    parsedDocument: matchedBase?.document ?? null,
    markdown: matchedBase?.markdown ?? null,
    historicalBanner: null,
  }
}

export type CompareSourceState = {
  documentId?: string
  extractionId: string
  sourceRevisionId: string | null
  source: PinnedExtractionSource
}

export type CompareEvidenceDispatchDeps = {
  getCurrentDocumentId?: () => string | undefined
  getCurrentDocument: () => ParsedDocument | null
  getCurrentSourceId: () => string | undefined
  getJobSourceRevisionId: (extractionId: string) => string | null
  getCachedCompareSource: () => CompareSourceState | null
  setCompareSource: (next: CompareSourceState | null) => void
  onJump: (anchor: ParsedEvidenceAnchor, link?: ReviewEvidenceLink, sourceRevisionId?: string | null) => void
  readPinnedSource: (extractionId: string, signal: AbortSignal) => Promise<PinnedExtractionSource | null>
  abortRef: { current: AbortController | null }
}

/**
 * Race-safe Compare evidence navigator: always cancels any in-flight historical source fetch
 * BEFORE evaluating the synchronous current-source fast path, requires an explicit current-source
 * match (never guessing when `currentSource` is omitted on intermediate snapshots), and switches
 * the displayed PDF + Markdown revision whenever jumping to historical evidence.
 */
export function dispatchCompareEvidence(
  deps: CompareEvidenceDispatchDeps,
  anchorId: string,
  occurrenceIds?: readonly string[],
  link?: ReviewEvidenceLink,
  context?: CompareEvidenceContext,
): void {
  deps.abortRef.current?.abort()
  deps.abortRef.current = null

  const filterAnchor = (doc: ParsedDocument | null): ParsedEvidenceAnchor | null => {
    const anchor = doc?.evidence_index.anchors.find(entry => entry.anchor_id === anchorId)
    if (!anchor) return null
    if (!occurrenceIds) return anchor
    return anchor.kind === 'text'
      ? { ...anchor, producer_observations: anchor.producer_observations.filter(occ => occurrenceIds.includes(occ.occurrence_id)) }
      : { ...anchor, producer_observations: anchor.producer_observations.filter(occ => occurrenceIds.includes(occ.occurrence_id)) }
  }

  const targetId = context?.extractionId
  const currentSourceId = deps.getCurrentSourceId()
  const targetSourceRevisionId = targetId ? deps.getJobSourceRevisionId(targetId) : null
  const revisionDisagrees = Boolean(targetSourceRevisionId && currentSourceId && targetSourceRevisionId !== currentSourceId)
  const revisionMatches = Boolean(targetSourceRevisionId && currentSourceId && targetSourceRevisionId === currentSourceId)
  const isCurrentSourceMatch =
    !context
    || (context.currentSource === true && !revisionDisagrees)
    || (context.currentSource === undefined && revisionMatches)

  if (isCurrentSourceMatch) {
    const currentAnchor = filterAnchor(deps.getCurrentDocument())
    if (currentAnchor) {
      deps.setCompareSource(null)
      deps.onJump(currentAnchor, link, currentSourceId ?? null)
      return
    }
  }

  if (!targetId) return

  const originDocumentId = deps.getCurrentDocumentId?.()
  const cached = deps.getCachedCompareSource()
  if (
    cached
    && cached.extractionId === targetId
    && (!originDocumentId || !cached.documentId || cached.documentId === originDocumentId)
  ) {
    const cachedAnchor = filterAnchor(cached.source.document)
    if (cachedAnchor) {
      deps.onJump(cachedAnchor, link, cached.sourceRevisionId ?? currentSourceId ?? null)
      return
    }
  }

  const controller = new AbortController()
  deps.abortRef.current = controller
  void deps.readPinnedSource(targetId, controller.signal).then(loaded => {
    if (controller.signal.aborted || !loaded) return
    if (originDocumentId && deps.getCurrentDocumentId && deps.getCurrentDocumentId() !== originDocumentId) return
    const historicalAnchor = filterAnchor(loaded.document)
    if (!historicalAnchor) return
    const liveSourceId = deps.getCurrentSourceId()
    const matchesLive = Boolean(targetSourceRevisionId && liveSourceId && targetSourceRevisionId === liveSourceId && context?.currentSource !== false)
    if (matchesLive) {
      deps.setCompareSource(null)
      deps.onJump(historicalAnchor, link, liveSourceId ?? null)
    } else {
      deps.setCompareSource({
        ...(originDocumentId ? { documentId: originDocumentId } : {}),
        extractionId: targetId,
        sourceRevisionId: targetSourceRevisionId,
        source: loaded,
      })
      deps.onJump(historicalAnchor, link, targetSourceRevisionId ?? liveSourceId ?? null)
    }
  }, () => {})
}

export type NavLocationSnapshot = {
  projectId: string
  documentId: string
  navGen: number
  view?: InspectorView
}

/**
 * Only auto-select a newly imported PDF if the researcher started the import from a document view
 * and did not navigate to another document or project while import was running.
 */
export function shouldAutoSelectImportedDocument(
  origin: NavLocationSnapshot,
  current: NavLocationSnapshot,
  firstDocId: string,
): boolean {
  return Boolean(
    firstDocId
    && origin.documentId
    && current.navGen === origin.navGen
    && current.projectId === origin.projectId
    && current.documentId === origin.documentId,
  )
}

/**
 * Only auto-select a newly admitted extraction and open Results if the researcher stayed on the
 * originating project, document, and rail view while template save and admission IPC ran.
 */
export function shouldSelectAdmittedExtraction(
  origin: NavLocationSnapshot,
  current: NavLocationSnapshot,
  matchedJobId: string | undefined,
): boolean {
  return Boolean(
    matchedJobId
    && origin.documentId
    && current.navGen === origin.navGen
    && current.projectId === origin.projectId
    && current.documentId === origin.documentId
    && (origin.view === undefined || current.view === origin.view),
  )
}

/**
 * Only auto-open a newly created template into a document's Template view if the researcher stayed
 * on the originating Project overview while template creation IPC ran (never overriding navigation
 * to another document or project).
 */
export function shouldOpenCreatedTemplate(
  origin: NavLocationSnapshot,
  current: NavLocationSnapshot,
  hasSources: boolean,
): boolean {
  return Boolean(
    hasSources
    && !origin.documentId
    && !current.documentId
    && current.navGen === origin.navGen
    && current.projectId === origin.projectId,
  )
}

/** True when a resume IPC rejection indicates the live extraction assignment changed or expired. */
export function isConnectionChangedError(reason: unknown): boolean {
  if (typeof reason === 'string') return reason === 'connection_changed'
  if (reason instanceof Error) return reason.message === 'connection_changed'
  if (typeof reason === 'object' && reason !== null) {
    const record = reason as { code?: unknown; message?: unknown }
    return record.code === 'connection_changed' || record.message === 'connection_changed'
  }
  return false
}

/** Builds the `resume` IPC payload after the researcher confirms inside the Consent dialog. */
export function buildResumeConsentParams(
  id: string,
  unknown: number,
  resumeTarget: Target | undefined,
  resumeReasoningTarget?: Target | undefined,
  originalBinding?: { selectionId?: string; controlVersion?: number },
): {
  id: string
  confirmedUnknown: boolean
  target?: Target
  reasoningTarget?: Target
  cleanRestart?: true
  confirmedOriginalTarget?: true
  expectedSelectionId?: string
  expectedControlVersion?: number
} {
  const binding = {
    ...(originalBinding?.selectionId ? { expectedSelectionId: originalBinding.selectionId } : {}),
    ...(typeof originalBinding?.controlVersion === 'number'
      ? { expectedControlVersion: originalBinding.controlVersion }
      : {}),
  }
  if (resumeTarget) {
    const distinctReasoning = distinctReasoningTarget(resumeTarget, resumeReasoningTarget)
    return {
      id,
      confirmedUnknown: !!unknown,
      target: resumeTarget,
      ...(distinctReasoning ? { reasoningTarget: distinctReasoning } : {}),
      cleanRestart: true,
      ...binding,
    }
  }
  return {
    id,
    confirmedUnknown: !!unknown,
    confirmedOriginalTarget: true,
    ...binding,
  }
}

/**
 * Executes direct resume when cached state permits; if the backend rejects with `'connection_changed'`
 * (stale renderer cache after provider reassignment), refreshes state and opens the Consent dialog.
 */
export async function resumeExtractionFlow(options: {
  job: Pick<JobSummary, 'id' | 'unknown' | 'inputs'>
  currentTarget: Target | undefined
  currentReasoningTarget?: Target | undefined
  callResume: (params: { id: string; confirmedUnknown: boolean }) => Promise<unknown>
  openConsent: () => void
  refresh?: () => void
}): Promise<boolean> {
  const { job, currentTarget, currentReasoningTarget, callResume, openConsent, refresh } = options
  if (needsResumeConsent(job, currentTarget, currentReasoningTarget)) {
    openConsent()
    return false
  }
  try {
    await callResume({ id: job.id, confirmedUnknown: false })
  } catch (reason) {
    if (isConnectionChangedError(reason)) {
      refresh?.()
      openConsent()
      return false
    }
    throw reason
  }
  refresh?.()
  return true
}

/**
 * Guards historical extraction selection through `guardNavigation` whenever switching either the
 * open document OR the selected template on the same document, so an unsaved/conflicted/open-input
 * edit on template A cannot be left desynchronized from selected template B.
 */
/** True when changing views or target job unmounts the currently displayed keyed Review component. */
export function shouldGuardJobViewSwitch(
  shownJobId: string | undefined,
  nextResolvedJobId: string | undefined,
  latestJobId: string | undefined,
): boolean {
  const nextShownJobId = nextResolvedJobId || latestJobId
  return Boolean(shownJobId && nextShownJobId && nextShownJobId !== shownJobId)
}

export function selectHistoricalJob(options: {
  job: Pick<JobSummary, 'id' | 'documentId' | 'inputs'> & { extractionSchemaId?: string | null }
  currentDocumentId: string
  currentSelectedSchemaId: string | null
  currentJobId?: string
  currentCut?: SavedReviewCut
  nextCut?: SavedReviewCut
  sources: readonly DesktopWorkspaceState['sources'][number][]
  schemas: readonly DesktopWorkspaceState['schemas'][number][]
  guardNavigation: (navigate: () => void) => void
  commitSelect: (documentId: string, jobId: string, cut?: SavedReviewCut) => void
  onSelectSchema: (extractionSchemaId: string) => void
}): boolean {
  const {
    job,
    currentDocumentId,
    currentSelectedSchemaId,
    currentJobId,
    sources,
    schemas,
    guardNavigation,
    commitSelect,
    onSelectSchema,
  } = options
  if (!job.documentId) return false
  const current = sources.find(s => s.documentId === job.documentId)
  if (!current) return false
  const revRow = schemas.find(s => s.id === job.inputs.schemaRevisionId)
  const nextSchemaId = job.extractionSchemaId ?? revRow?.extractionSchemaId ?? null
  const commit = () => {
    commitSelect(current.documentId, job.id, options.nextCut)
    if (nextSchemaId) onSelectSchema(nextSchemaId)
  }
  const switchingDocument = Boolean(currentDocumentId && current.documentId !== currentDocumentId)
  const switchingSchema = Boolean(currentDocumentId && nextSchemaId && nextSchemaId !== currentSelectedSchemaId)
  const switchingJob = Boolean(currentDocumentId && currentJobId && job.id !== currentJobId)
  const switchingCut = options.currentCut?.snapshotVersion !== options.nextCut?.snapshotVersion ||
    options.currentCut?.feedbackVersion !== options.nextCut?.feedbackVersion
  if (switchingDocument || switchingSchema || switchingJob || switchingCut) {
    guardNavigation(commit)
  } else {
    commit()
  }
  return true
}

/**
 * Subscribes to Rust Tray Quit's `free://flush-before-quit` event, flushes any pending
 * template edits, and acknowledges with `quit_flush_ack({ id, ok })` — returning `ok: false`
 * on conflict or save failure so Rust aborts tray exit and re-shows the window.
 */
export function bindTrayQuitFlush(
  subscribe: (handler: (id: string) => void | Promise<void>) => Promise<() => void>,
  getFlush: () => (() => Promise<void>) | null,
  ack: (id: string, ok: boolean) => Promise<unknown>,
  onError?: (reason: unknown) => void,
): () => void {
  let active = true
  let unlisten: (() => void) | undefined
  void subscribe(async id => {
    if (!active) return
    let ok = true
    try {
      const flush = getFlush()
      if (flush) await flush()
    } catch (reason) {
      ok = false
      onError?.(reason)
    } finally {
      await ack(id, ok).catch(() => {})
    }
  }).then(stop => {
    if (active) unlisten = stop
    else stop()
  }, reason => {
    if (active) onError?.(reason)
  })
  return () => {
    active = false
    unlisten?.()
  }
}

export function consentState(
  send: Send,
  current: Target | undefined,
  replacement: Target | undefined,
  confirmedUnknown: boolean,
  currentReasoning?: Target | undefined,
  replacementReasoning?: Target | undefined,
) {
  const target = replacement ?? send.target
  const reasoningTarget = distinctReasoningTarget(
    target,
    replacement ? replacementReasoning : send.reasoningTarget,
  )
  const changed =
    (send.kind === 'admit' || !!replacement)
    && !jobTargetsMatchLive({ target, reasoningTarget }, current, currentReasoning)
  const unknown = send.kind === 'resume' ? send.unknown : 0
  // Keep the switch toggle visible while checked so the user can uncheck to revert to the job's original target.
  const canSwitch =
    send.kind === 'resume'
    && (!!replacement || (!!current && !jobTargetsMatchLive({ target: send.target, reasoningTarget: send.reasoningTarget }, current, currentReasoning)))
  const canConfirm = !changed && (unknown === 0 || confirmedUnknown)
  return {
    target,
    reasoningTarget,
    changed,
    unknown,
    canSwitch,
    canConfirm,
    resumeTarget: replacement,
    resumeReasoningTarget: replacement ? reasoningTarget : undefined,
  }
}

export function shouldAutoOpenWizard(
  data: DesktopWorkspaceState | undefined,
  archive: Status | undefined,
  wizardDismissed: boolean,
): boolean {
  return !!data?.preferences.wizardNeeded && !archive?.recovery && !archive?.restart && !wizardDismissed
}

export function syncOcrPreference(
  currentOcr: OcrModel,
  prevPrefOcr: OcrModel,
  nextPrefOcr: OcrModel,
): { ocrModel: OcrModel; prefOcr: OcrModel } {
  if (nextPrefOcr !== prevPrefOcr) return { ocrModel: nextPrefOcr, prefOcr: nextPrefOcr }
  return { ocrModel: currentOcr, prefOcr: prevPrefOcr }
}

export function bindDrop(
  subscribe: (receive: (files: Ticket[]) => void) => Promise<void>,
  onFiles: (files: Ticket[]) => void,
  hasOpenDialog: () => boolean,
) {
  let active = true
  void subscribe(files => {
    if (active && !hasOpenDialog()) onFiles(files)
  }).catch(() => {})
  return () => { active = false }
}

export type BatchConsentResolution = {
  confirmed: boolean
  confirmedUnknown: boolean
  switchToCurrentTarget: boolean
  confirmedTarget?: Target
  confirmedReasoningTarget?: Target | null
}

export type ConsentedResumeJob = {
  jobId: string
  documentId?: string
  selectionId?: string
  controlVersion?: number
  unknownCount: number
  target: Target
  reasoningTarget?: Target
  sourceName: string
}

export type BatchResumeItem = {
  id: string
  documentId?: string
  target?: Target
  reasoningTarget?: Target | null
  cleanRestart?: true
  expectedSelectionId?: string
  expectedControlVersion?: number
  confirmedOriginalTarget?: true
  confirmedUnknown: boolean
  confirmUnknownCalls: boolean
}

export type BatchResumeResultItem =
  | { id?: string; documentId: string; ok: true }
  | { id?: string; documentId: string; ok: false; code: string; message: string }

export type BatchConsentDestination = {
  target: Target
  reasoningTarget?: Target
  count: number
  isCurrent: boolean
  recoverable: boolean
}

export type BatchResumeDecision = {
  batchId: string
  confirmedUnknown: boolean
  switchToCurrentTarget: boolean
  consentedJobs: readonly ConsentedResumeJob[]
}

export type BatchConsentSummary = {
  kind: BatchActionConfirmation['kind']
  title: string
  confirmLabel: string
  target: Target | undefined
  reasoningTarget?: Target | undefined
  destinations: BatchConsentDestination[]
  templateLabel: string
  names: string[]
  totalUnknown: number
  mismatchedCount: number
  unrecoverableOriginalCount: number
  resumableJobIds: string[]
  resumableJobs: ConsentedResumeJob[]
  batchId: string | null
}

/**
 * Resolves the extraction template (`extractionSchemaId`) that owns a specific extraction job
 * so opening a batch member syncs the active template instead of rendering read-only against
 * a different selected template.
 */
export function resolveSchemaIdForExtraction(
  extractionId: string | null | undefined,
  jobs: readonly DesktopJobSummary[],
  schemas: readonly DesktopSchemaRecord[],
): string | null {
  if (!extractionId) return null
  const matchedJob = jobs.find(j => j.id === extractionId)
  if (!matchedJob) return null
  if (matchedJob.extractionSchemaId) return matchedJob.extractionSchemaId
  return schemas.find(s => s.id === matchedJob.inputs.schemaRevisionId)?.extractionSchemaId ?? null
}

/**
 * Submits multi-PDF ingestion tickets in chunks of `<= MAX_NAMED_INGESTIONS` (50) so selecting
 * or dropping 51–256 PDFs queues every file instead of failing Rust's 50-file IPC cap.
 */
export async function queueTicketsInChunks(options: {
  projectId: string
  ocr: boolean
  ocrModel: OcrModel
  layout: SourceLayoutOption
  files: readonly Ticket[]
  chunkSize?: number
  enqueue?: typeof queueSourceIngestions
  onChunkQueued?: (queued: { ingestions: SourceIngestion[]; workflowIds: string[] }) => void
}): Promise<{ ingestions: SourceIngestion[]; workflowIds: string[] }> {
  const {
    projectId,
    ocr,
    ocrModel,
    layout,
    files,
    chunkSize = MAX_NAMED_INGESTIONS,
    enqueue = queueSourceIngestions,
    onChunkQueued,
  } = options
  const allIngestions: SourceIngestion[] = []
  const allWorkflowIds: string[] = []
  const limit = Math.max(1, Math.floor(chunkSize))
  for (let offset = 0; offset < files.length; offset += limit) {
    const slice = files.slice(offset, offset + limit)
    const queued = await enqueue({
      projectId,
      ocr,
      ocrModel,
      files: slice.map(({ ticket }) => ({ ticket, layout })),
    })
    allIngestions.push(...queued.ingestions)
    allWorkflowIds.push(...queued.workflowIds)
    onChunkQueued?.(queued)
  }
  return { ingestions: allIngestions, workflowIds: allWorkflowIds }
}

/**
 * Lists project source ingestions while chunking explicit `workflowIds` to `<= MAX_NAMED_INGESTIONS` (50)
 * so >50 concurrent imports never breach sidecar `listSourceIngestions` validation.
 */
export async function listSourceIngestionsChunked(options: {
  projectId: string
  workflowIds: readonly string[]
  chunkSize?: number
  list?: (params: { projectId: string; workflowIds?: string[] }) => Promise<{ ingestions: SourceIngestion[]; absent: string[] }>
}): Promise<{ ingestions: SourceIngestion[]; absent: string[] }> {
  const {
    projectId,
    workflowIds,
    chunkSize = MAX_NAMED_INGESTIONS,
    list = params => call<{ ingestions: SourceIngestion[]; absent: string[] }>('listSourceIngestions', params),
  } = options
  if (workflowIds.length === 0) {
    return list({ projectId })
  }
  const limit = Math.max(1, Math.floor(chunkSize))
  if (workflowIds.length <= limit) {
    return list({ projectId, workflowIds: [...workflowIds] })
  }
  const byId = new Map<string, SourceIngestion>()
  const absent = new Set<string>()
  for (let offset = 0; offset < workflowIds.length; offset += limit) {
    const slice = workflowIds.slice(offset, offset + limit)
    const part = await list({ projectId, workflowIds: slice })
    for (const row of part.ingestions) {
      byId.set(row.workflowId, row)
    }
    for (const id of part.absent) {
      absent.add(id)
    }
  }
  for (const id of byId.keys()) {
    absent.delete(id)
  }
  return { ingestions: [...byId.values()], absent: [...absent] }
}

/**
 * Executes batch resume strictly over the exact job snapshot the researcher consented to,
 * refusing any job whose unknown-outcome request count increased or whose target changed
 * while the confirmation dialog was open.
 */
export async function executeBatchResume(options: {
  workspace: DesktopWorkspaceState
  decision: BatchResumeDecision
  callResumeBatch?: (params: { items: BatchResumeItem[] }) => Promise<{ results: BatchResumeResultItem[] }>
  callResume?: (params: ReturnType<typeof buildResumeConsentParams>) => Promise<unknown>
}): Promise<{ resumed: string[]; skippedChanged: string[]; failed: Array<{ sourceName: string; code: string; message: string }> }> {
  const { workspace, decision, callResumeBatch, callResume } = options
  const { fields: currentTarget, reasoning: currentReasoning } = extractDestinations(workspace)
  const resumed: string[] = []
  const skippedChanged: string[] = []
  const failed: Array<{ sourceName: string; code: string; message: string }> = []
  const prepared: Array<{
    spec: ConsentedResumeJob
    replacementTarget?: Target
    replacementReasoningTarget?: Target
    clearReasoningOnSwitch: boolean
    item: BatchResumeItem
  }> = []
  for (const spec of decision.consentedJobs) {
    const liveJob = workspace.jobs.find(j => j.id === spec.jobId)
    if (!liveJob || !jobControls(liveJob).canResume) continue
    const liveReasoning = distinctReasoningTarget(liveJob.inputs.target, liveJob.inputs.reasoningTarget)
    const specReasoning = distinctReasoningTarget(spec.target, spec.reasoningTarget)
    const reasoningUnchanged = specReasoning
      ? sameTarget(liveReasoning, specReasoning)
      : !liveReasoning
    const selectionUnchanged = !spec.selectionId || !liveJob.inputs.selectionId || liveJob.inputs.selectionId === spec.selectionId
    const controlVersionUnchanged =
      typeof spec.controlVersion !== 'number'
      || typeof liveJob.controlVersion !== 'number'
      || liveJob.controlVersion === spec.controlVersion
    if (
      liveJob.unknown > spec.unknownCount
      || !sameTarget(liveJob.inputs.target, spec.target)
      || !reasoningUnchanged
      || !selectionUnchanged
      || !controlVersionUnchanged
    ) {
      skippedChanged.push(spec.sourceName)
      continue
    }
    const targetMismatch = !jobTargetsMatchLive(
      { target: spec.target, reasoningTarget: specReasoning },
      currentTarget,
      currentReasoning,
    )
    let replacementTarget: Target | undefined
    let replacementReasoningTarget: Target | undefined
    let clearReasoningOnSwitch = false
    if (decision.switchToCurrentTarget && targetMismatch) {
      if (!currentTarget) {
        skippedChanged.push(spec.sourceName)
        continue
      }
      replacementTarget = currentTarget
      replacementReasoningTarget = distinctReasoningTarget(currentTarget, currentReasoning)
      clearReasoningOnSwitch = Boolean(specReasoning && !replacementReasoningTarget)
    } else if (!decision.switchToCurrentTarget && targetMismatch) {
      const originalActive =
        isTargetRecoverable(workspace, spec.target)
        && (!specReasoning || isTargetRecoverable(workspace, specReasoning))
      if (!originalActive) {
        skippedChanged.push(spec.sourceName)
        continue
      }
    }
    const confirmedUnknown = decision.confirmedUnknown && spec.unknownCount > 0
    const selectionId = spec.selectionId ?? liveJob.inputs.selectionId
    const controlVersion = typeof spec.controlVersion === 'number' ? spec.controlVersion : liveJob.controlVersion
    const resolvedDocId =
      spec.documentId
      ?? liveJob.documentId
      ?? workspace.sources.find(s => s.id === liveJob.inputs.sourceRevisionId)?.documentId
      ?? workspace.projectSources.find(ps => ps.id === liveJob.inputs.sourceRevisionId)?.documentId
    const item: BatchResumeItem = {
      id: spec.jobId,
      ...(resolvedDocId ? { documentId: resolvedDocId } : {}),
      ...(replacementTarget
        ? {
            target: replacementTarget,
            ...(replacementReasoningTarget
              ? { reasoningTarget: replacementReasoningTarget }
              : clearReasoningOnSwitch
                ? { reasoningTarget: null }
                : {}),
            cleanRestart: true,
          }
        : { confirmedOriginalTarget: true }),
      ...(selectionId ? { expectedSelectionId: selectionId } : {}),
      ...(typeof controlVersion === 'number' ? { expectedControlVersion: controlVersion } : {}),
      confirmedUnknown,
      confirmUnknownCalls: confirmedUnknown,
    }
    prepared.push({ spec, replacementTarget, replacementReasoningTarget, clearReasoningOnSwitch, item })
  }
  if (prepared.length === 0) return { resumed, skippedChanged, failed }
  if (callResumeBatch) {
    const response = await callResumeBatch({ items: prepared.map(entry => entry.item) })
    const results = response?.results ?? []
    for (let i = 0; i < prepared.length; i += 1) {
      const entry = prepared[i]!
      const outcome =
        results.find(r => (r.id && r.id === entry.spec.jobId) || (entry.spec.documentId && r.documentId === entry.spec.documentId))
        ?? results[i]
      if (!outcome || outcome.ok) {
        resumed.push(entry.spec.jobId)
        continue
      }
      if (
        outcome.code === 'connection_changed'
        || outcome.code === 'control_conflict'
        || outcome.code === 'selection_stale'
      ) {
        skippedChanged.push(entry.spec.sourceName)
      } else {
        failed.push({ sourceName: entry.spec.sourceName, code: outcome.code, message: outcome.message })
      }
    }
    return { resumed, skippedChanged, failed }
  }
  if (callResume) {
    for (const entry of prepared) {
      const confirmedUnknownCount = decision.confirmedUnknown ? entry.spec.unknownCount : 0
      await callResume(
        buildResumeConsentParams(
          entry.spec.jobId,
          confirmedUnknownCount,
          entry.replacementTarget,
          entry.replacementReasoningTarget,
          { selectionId: entry.item.expectedSelectionId, controlVersion: entry.item.expectedControlVersion },
        ),
      )
      resumed.push(entry.spec.jobId)
    }
  }
  return { resumed, skippedChanged, failed }
}

/**
 * Builds the single batch-level consent summary for opening, re-running, or resuming a batch,
 * aggregating unknown-outcome call counts, exact consented job specs, and every distinct destination.
 */
export function buildBatchConsentSummary(
  action: BatchActionConfirmation,
  workspace: DesktopWorkspaceState,
): BatchConsentSummary {
  const { fields: currentTarget, reasoning: currentReasoning } = extractDestinations(workspace)
  const sourceNameById = new Map<string, string>()
  for (const source of workspace.sources) {
    sourceNameById.set(source.documentId, source.name)
    sourceNameById.set(source.id, source.name)
  }
  for (const source of workspace.projectSources) {
    if (source.documentId && !sourceNameById.has(source.documentId)) {
      sourceNameById.set(source.documentId, source.name)
    }
    if (!sourceNameById.has(source.id)) sourceNameById.set(source.id, source.name)
  }

  const schemaRow = workspace.schemas.find(s => s.id === action.schemaRevisionId)
  const schemaSummary = workspace.extractionSchemas?.find(
    s => s.latestRevisionId === action.schemaRevisionId || s.id === schemaRow?.extractionSchemaId,
  )
  const schemaName = action.batch?.extractionSchemaName ?? schemaSummary?.name ?? 'Extraction Template'
  const revisionNumber = action.batch?.schemaRevisionNumber ?? schemaRow?.revisionNumber ?? schemaSummary?.latestRevisionNumber
  const scopeWord = RECORD_SCOPE_WORDS[action.strategy === 'CATALOG' ? 'records' : 'document'].perDocument
  const templateLabel = [
    schemaName,
    revisionNumber ? `Revision ${revisionNumber}` : null,
    scopeWord,
  ].filter(Boolean).join(' · ')

  if (action.kind === 'resume' && action.batch) {
    const memberIds = new Set(action.batch.members.map(m => m.extractionId))
    const resumable = workspace.jobs.filter(j => memberIds.has(j.id) && jobControls(j).canResume)
    const totalUnknown = resumable.reduce((sum, j) => sum + j.unknown, 0)
    const mismatched = resumable.filter(j => !jobTargetsMatchLive(j.inputs, currentTarget, currentReasoning))
    const isJobRecoverable = (job: DesktopJobSummary) => {
      const r = distinctReasoningTarget(job.inputs.target, job.inputs.reasoningTarget)
      return isTargetRecoverable(workspace, job.inputs.target) && (!r || isTargetRecoverable(workspace, r))
    }
    const unrecoverableOriginalCount = mismatched.filter(j => !isJobRecoverable(j)).length
    const destinations: BatchConsentDestination[] = []
    for (const j of resumable) {
      const jobReasoning = distinctReasoningTarget(j.inputs.target, j.inputs.reasoningTarget)
      const existing = destinations.find(entry => {
        if (!sameTarget(entry.target, j.inputs.target)) return false
        if (jobReasoning) return Boolean(entry.reasoningTarget && sameTarget(entry.reasoningTarget, jobReasoning))
        return !entry.reasoningTarget
      })
      if (existing) {
        existing.count += 1
      } else {
        destinations.push({
          target: { ...j.inputs.target },
          ...(jobReasoning ? { reasoningTarget: { ...jobReasoning } } : {}),
          count: 1,
          isCurrent: jobTargetsMatchLive(j.inputs, currentTarget, currentReasoning),
          recoverable: isJobRecoverable(j),
        })
      }
    }
    const memberDocByJobId = new Map(action.batch.members.map(m => [m.extractionId, m.sourceDocumentId]))
    const sourceDocByRevId = new Map<string, string>()
    for (const source of workspace.sources) sourceDocByRevId.set(source.id, source.documentId)
    for (const ps of workspace.projectSources) {
      if (ps.documentId && !sourceDocByRevId.has(ps.id)) sourceDocByRevId.set(ps.id, ps.documentId)
    }
    const resumableJobs: ConsentedResumeJob[] = resumable.map(j => {
      const jobReasoning = distinctReasoningTarget(j.inputs.target, j.inputs.reasoningTarget)
      const resolvedDocId = j.documentId ?? memberDocByJobId.get(j.id) ?? sourceDocByRevId.get(j.inputs.sourceRevisionId)
      return {
        jobId: j.id,
        ...(resolvedDocId ? { documentId: resolvedDocId } : {}),
        ...(j.inputs.selectionId ? { selectionId: j.inputs.selectionId } : {}),
        ...(typeof j.controlVersion === 'number' ? { controlVersion: j.controlVersion } : {}),
        unknownCount: j.unknown,
        target: { ...j.inputs.target },
        ...(jobReasoning ? { reasoningTarget: { ...jobReasoning } } : {}),
        sourceName: j.inputs.sourceName,
      }
    })
    const names = resumable.map(j => j.inputs.sourceName)
    const first = resumable[0]
    const firstReasoning = first
      ? distinctReasoningTarget(first.inputs.target, first.inputs.reasoningTarget)
      : currentReasoning
    return {
      kind: 'resume',
      title: 'Confirm batch resume',
      confirmLabel: `Resume ${resumable.length} ${resumable.length === 1 ? 'document' : 'documents'}`,
      target: first?.inputs.target ?? currentTarget,
      ...(firstReasoning ? { reasoningTarget: { ...firstReasoning } } : {}),
      destinations,
      templateLabel,
      names,
      totalUnknown,
      mismatchedCount: mismatched.length,
      unrecoverableOriginalCount,
      resumableJobIds: resumable.map(j => j.id),
      resumableJobs,
      batchId: action.batch.batchExtractionId,
    }
  }

  const names = action.sourceDocumentIds.map(id => sourceNameById.get(id) ?? id)
  return {
    kind: action.kind,
    title: action.kind === 'rerun' ? 'Confirm run again' : 'Confirm batch extraction',
    confirmLabel: action.kind === 'rerun'
      ? `Run ${names.length} ${names.length === 1 ? 'document' : 'documents'} again`
      : `Extract ${names.length} ${names.length === 1 ? 'document' : 'documents'}`,
    target: currentTarget,
    ...(currentReasoning ? { reasoningTarget: { ...currentReasoning } } : {}),
    destinations: currentTarget
      ? [{
          target: { ...currentTarget },
          ...(currentReasoning ? { reasoningTarget: { ...currentReasoning } } : {}),
          count: names.length,
          isCurrent: true,
          recoverable: true,
        }]
      : [],
    templateLabel,
    names,
    totalUnknown: 0,
    mismatchedCount: 0,
    unrecoverableOriginalCount: 0,
    resumableJobIds: [],
    resumableJobs: [],
    batchId: action.batch?.batchExtractionId ?? null,
  }
}

function formatDestinationPair(
  fields: Target,
  reasoning?: Target,
  connectionRecords?: readonly NamedConnectionRecord[] | null,
): readonly (readonly [string, string])[] {
  const fieldsAccount = formatConnectionIdentity(
    fields.id,
    connectionRecords,
    (fields as Target & { name?: string }).name,
  )
  const distinctReasoning = distinctReasoningTarget(fields, reasoning)
  if (distinctReasoning) {
    const reasoningAccount = formatConnectionIdentity(
      distinctReasoning.id,
      connectionRecords,
      (distinctReasoning as Target & { name?: string }).name,
    )
    return [
      ['Field values', [fieldsAccount, providers[fields.provider], fields.model, fields.baseUrl].filter(Boolean).join(' · ')] as const,
      ['Reasoning', [reasoningAccount, providers[distinctReasoning.provider], distinctReasoning.model, distinctReasoning.baseUrl].filter(Boolean).join(' · ')] as const,
    ]
  }
  return [
    ...(fieldsAccount ? [['Connection', fieldsAccount] as const] : []),
    ['Provider', providers[fields.provider]] as const,
    ['Model', fields.model] as const,
    ['Destination', fields.baseUrl] as const,
  ]
}

export function SchemaSuggestionConsentDialog({
  summary, onResolve,
}: {
  summary: SchemaSuggestionConsent
  onResolve: (confirmed: boolean) => void
}) {
  const { data } = useSession()
  const issue = suggestionConsentIssue(data, summary)
  const { target, sources, retry } = summary
  const credential = target.provider === 'claude-code' || target.provider === 'codex-cli'
    ? 'Local CLI sign-in'
    : target.credential === 'session' ? 'Session API key'
      : target.credential === 'remembered' ? 'System keychain' : 'No API key'
  return (
    <Dialog
      title={retry ? 'Suggest common fields again?' : 'Suggest common fields?'}
      close={() => onResolve(false)}
      confirm={{ label: 'Send and suggest', disabled: Boolean(issue), run: () => onResolve(true) }}
    >
      <ChatStep
        title="Template suggestion model"
        detail={[
          ...formatDestinationPair(target, undefined, data.connectionRecords),
          ['Credential', credential],
        ]}
        error={issue === 'connection_changed'
          ? 'The connection or credential changed. Cancel and check the new destination.'
          : issue === 'stale_source'
            ? 'The selected documents changed. Cancel and check their current revisions.'
            : undefined}
      >
        <p>Send the text of {sources.length === 1 ? 'this PDF' : `these ${sources.length} PDFs`} to this model.
          {' '}FREE will save the common fields as a template for review. Multiple requests may incur charges.</p>
        {retry && <p>This reads the original revisions again. Earlier templates and edits are kept.</p>}
        <ul aria-label="PDF revisions to send" className="max-h-[28dvh] space-y-2 overflow-y-auto" tabIndex={0}>
          {sources.map(source => (
            <li key={source.documentId}>
              <span className="block font-semibold">{source.name}</span>
              <span className="text-compact text-ink-muted">
                {source.revisionId === source.currentRevisionId ? 'Current revision' : 'Earlier revision'}
                {' '}<code>{source.revisionId}</code>
              </span>
            </li>
          ))}
        </ul>
      </ChatStep>
    </Dialog>
  )
}

export function BatchConsentDialog({
  summary,
  currentTarget,
  currentReasoningTarget,
  connectionRecords: connectionRecordsProp,
  onResolve,
}: {
  summary: BatchConsentSummary
  currentTarget: Target | undefined
  currentReasoningTarget?: Target | undefined
  connectionRecords?: readonly NamedConnectionRecord[] | null
  onResolve: (result: BatchConsentResolution) => void
}) {
  const { data: sessionData } = useSession()
  const connectionRecords = connectionRecordsProp ?? sessionData?.connectionRecords
  const [confirmedUnknown, setConfirmedUnknown] = useState(false)
  const [switchToCurrentTarget, setSwitchToCurrentTarget] = useState(false)
  const showMixedDestinations =
    summary.kind === 'resume' && !switchToCurrentTarget && summary.destinations.length > 1
  const target = switchToCurrentTarget && currentTarget ? currentTarget : summary.target
  const reasoningTarget = switchToCurrentTarget
    ? distinctReasoningTarget(currentTarget, currentReasoningTarget)
    : distinctReasoningTarget(target, summary.reasoningTarget)
  const targetMissing = !showMixedDestinations && !target
  const openTargetDrifted =
    summary.kind !== 'resume'
    && Boolean(summary.target)
    && !jobTargetsMatchLive(
      { target: summary.target!, reasoningTarget: summary.reasoningTarget },
      currentTarget,
      currentReasoningTarget,
    )
  const resumeTargetBlocked =
    summary.kind === 'resume'
    && ((summary.unrecoverableOriginalCount > 0 && !switchToCurrentTarget) || (switchToCurrentTarget && !currentTarget))
  const canConfirm = !targetMissing
    && !openTargetDrifted
    && !resumeTargetBlocked
    && (summary.totalUnknown === 0 || confirmedUnknown)
    && (summary.kind !== 'resume' || summary.resumableJobIds.length > 0)
  const shownNames = summary.names.slice(0, 8)
  const remainingCount = summary.names.length - shownNames.length
  const destinationDetails: readonly (readonly [string, string])[] = showMixedDestinations
    ? summary.destinations.map((dest, index) => {
        const baseAccount = formatConnectionIdentity(
          dest.target.id,
          connectionRecords,
          (dest.target as Target & { name?: string }).name,
        )
        const base = [baseAccount, providers[dest.target.provider], dest.target.model, dest.target.baseUrl]
          .filter(Boolean)
          .join(' · ')
        const reasoningAccount = dest.reasoningTarget
          ? formatConnectionIdentity(
              dest.reasoningTarget.id,
              connectionRecords,
              (dest.reasoningTarget as Target & { name?: string }).name,
            )
          : ''
        const dual = dest.reasoningTarget
          ? ` | Reasoning: ${[reasoningAccount, providers[dest.reasoningTarget.provider], dest.reasoningTarget.model, dest.reasoningTarget.baseUrl].filter(Boolean).join(' · ')}`
          : ''
        return [
          `Destination ${index + 1} (${dest.count} ${dest.count === 1 ? 'doc' : 'docs'})`,
          `${base}${dual}${dest.recoverable ? '' : ' (removed)'}`,
        ] as const
      })
    : target
      ? formatDestinationPair(target, reasoningTarget, connectionRecords)
      : []

  return (
    <Dialog
      title={summary.title}
      close={() => onResolve({ confirmed: false, confirmedUnknown: false, switchToCurrentTarget: false })}
      confirm={{
        label: summary.confirmLabel,
        disabled: !canConfirm,
        run: () => onResolve({
          confirmed: true,
          confirmedUnknown,
          switchToCurrentTarget,
          ...(summary.kind !== 'resume' && target
            ? {
                confirmedTarget: { ...target },
                confirmedReasoningTarget: reasoningTarget ? { ...reasoningTarget } : null,
              }
            : {}),
        }),
      }}
    >
      {summary.kind === 'resume' && summary.mismatchedCount > 0 && currentTarget && (
        <label className="flex cursor-pointer items-center gap-2">
          <input
            type="checkbox"
            className="accent-accent"
            checked={switchToCurrentTarget}
            onChange={event => setSwitchToCurrentTarget(event.target.checked)}
          />
          Switch {summary.mismatchedCount} mismatched {summary.mismatchedCount === 1 ? 'extraction' : 'extractions'} to the current connection and restart
        </label>
      )}
      <ChatStep
        title="Extraction model"
        detail={[
          ['Template', summary.templateLabel],
          ...destinationDetails,
        ]}
        error={
          targetMissing
            ? explain('connection_missing')
            : openTargetDrifted
              ? 'The extraction destination changed while this dialog was open. Cancel and confirm the updated destination.'
              : summary.kind === 'resume' && summary.unrecoverableOriginalCount > 0 && !switchToCurrentTarget
                ? 'One or more paused documents used a removed or forgotten connection. Switch to the current connection to resume.'
                : summary.kind === 'resume' && summary.mismatchedCount > 0 && !switchToCurrentTarget
                  ? 'One or more paused documents used a different connection. Confirm original targets or switch to the current connection.'
                  : undefined
        }
      >
        <p className="m-0">
          {summary.kind === 'rerun'
            ? 'This starts a new batch extraction over the same documents while keeping the previous batch unchanged.'
            : summary.kind === 'resume'
              ? `Resume ${summary.names.length} paused or interrupted ${summary.names.length === 1 ? 'document' : 'documents'} in this batch.`
              : `Send ${summary.names.length} ${summary.names.length === 1 ? 'document' : 'documents'} to the selected model.`}
        </p>
        {shownNames.length > 0 && (
          <ul className="mt-1 list-disc pl-5">
            {shownNames.map((name, index) => <li key={index}>{name}</li>)}
            {remainingCount > 0 && <li className="text-ink-muted">+{remainingCount} more</li>}
          </ul>
        )}
      </ChatStep>
      {summary.totalUnknown > 0 && (
        <label className="flex cursor-pointer items-center gap-2 text-danger">
          <input
            type="checkbox"
            className="accent-accent"
            required
            checked={confirmedUnknown}
            onChange={event => setConfirmedUnknown(event.target.checked)}
          />
          I accept the risk of a double charge for {summary.totalUnknown} {summary.totalUnknown === 1 ? 'request' : 'requests'} with an unknown outcome across this batch.
        </label>
      )}
    </Dialog>
  )
}

export function ProviderApplyConsentDialog({
  changes,
  onResolve,
}: {
  changes: readonly ProviderDestinationChange[]
  onResolve: (confirmed: boolean) => void
}) {
  const reasonLabel = (reason: ProviderDestinationChange['reason']) =>
    reason === 'new_destination'
      ? 'New remote destination'
      : reason === 'changed_base_url'
        ? 'Changed Base URL'
        : 'Updated API key'

  return (
    <Dialog
      title="Confirm remote provider destination"
      close={() => onResolve(false)}
      confirm={{
        label: 'Confirm and apply',
        run: () => onResolve(true),
      }}
    >
      <p className="m-0">
        Applying these model settings will activate the following remote provider{' '}
        {changes.length === 1 ? 'destination' : 'destinations'}. Credentials and requests will only be sent to the hosts listed below.
      </p>
      <ul className="space-y-2 rounded-xl border border-line bg-surface-muted/60 p-3 text-compact">
        {changes.map(change => (
          <li key={`${change.connectionId}:${change.baseUrl}`} className="space-y-0.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong className="text-ink">{change.name} · {providers[change.provider]}</strong>
              <span className="text-[11px] text-ink-muted">{reasonLabel(change.reason)}</span>
            </div>
            <p className="m-0 font-mono text-[11.5px] break-all text-ink-muted">{change.baseUrl}</p>
          </li>
        ))}
      </ul>
    </Dialog>
  )
}

export function Consent({
  send,
  close,
  callResume,
}: {
  send: Extract<Send, { kind: 'resume' }>
  close: () => void
  callResume?: (params: object) => Promise<unknown>
}) {
  const { data, refresh } = useSession()
  const [replacement, setReplacement] = useState<Target>()
  const [replacementReasoning, setReplacementReasoning] = useState<Target>()
  const [confirmedUnknown, setConfirmedUnknown] = useState(false)
  const [resuming, setResuming] = useState(false)
  const resumingRef = useRef(false)
  const [resumeError, setResumeError] = useState('')
  const { fields: current, reasoning: currentReasoning } = extractDestinations(data)
  const {
    target,
    reasoningTarget,
    changed,
    unknown,
    canSwitch,
    canConfirm,
    resumeTarget,
    resumeReasoningTarget,
  } = consentState(send, current, replacement, confirmedUnknown, currentReasoning, replacementReasoning)
  const template = [
    send.schemaName,
    send.revision && `Revision ${send.revision}`,
    send.scope && RECORD_SCOPE_WORDS[send.scope].perDocument,
  ].filter(Boolean).join(' · ')
  const handleClose = () => {
    if (resumingRef.current) return
    close()
  }
  const invokeResume = callResume ?? (params => call('resume', params))
  return <Dialog title="Confirm resume" locked={resuming} close={handleClose} confirm={{
    label: resuming ? 'Resuming…' : 'Resume extraction',
    disabled: !canConfirm || resuming,
    run: () => {
      if (resumingRef.current) return
      resumingRef.current = true
      setResuming(true)
      setResumeError('')
      void invokeResume(
        buildResumeConsentParams(send.id, unknown, resumeTarget, resumeReasoningTarget, {
          selectionId: send.selectionId,
          controlVersion: send.controlVersion,
        }),
      )
        .then(() => {
          resumingRef.current = false
          refresh?.()
          close()
        })
        .catch(reason => {
          resumingRef.current = false
          setResumeError(explain(reason))
          setResuming(false)
        })
    },
  }}>
    {canSwitch &&
      <label className="flex cursor-pointer items-center gap-2">
        <input type="checkbox" className="accent-accent" checked={!!replacement}
          onChange={event => {
            if (event.target.checked && current) {
              setReplacement({ ...current })
              setReplacementReasoning(currentReasoning ? { ...currentReasoning } : undefined)
            } else {
              setReplacement(undefined)
              setReplacementReasoning(undefined)
            }
          }} />
        Switch to the current connection and restart extraction
      </label>}
    <ChatStep title="Extraction model"
      detail={[
        ...(template ? [['Template', template] as const] : []),
        ...formatDestinationPair(target, reasoningTarget, data.connectionRecords),
      ]}
      error={changed ? explain('connection_changed') : resumeError || undefined}>
      <strong>{send.description}</strong>
      <ul className="list-disc pl-5">{send.names.map((name, i) => <li key={i}>{name}</li>)}</ul>
    </ChatStep>
    {unknown > 0 && <label className="flex cursor-pointer items-center gap-2 text-danger">
      <input type="checkbox" className="accent-accent" required checked={confirmedUnknown}
        onChange={event => setConfirmedUnknown(event.target.checked)} />
      I accept the risk of a double charge for {unknown} {unknown === 1 ? 'request' : 'requests'} with an unknown outcome.
    </label>}
  </Dialog>
}

/**
 * Flushes pending edits/saves (including in-flight or failed manual Review saves) BEFORE admitting
 * a new extraction that includes the currently open source document and would unmount its keyed Review.
 */
/**
 * True while manual Review decisions on the active document must remain locked: either an admission
 * targeting the active source revision is in flight OR a newly admitted job for this document has not
 * yet arrived in `state.jobs` (preventing fallback `shown = job ?? latestJob` from exposing the old run).
 */
/**
 * Executes confirmation inside the Stop extraction dialog: resolves `true` on success, rejects
 * with the IPC error on failure (never silently pretending the user canceled!), and always
 * refreshes workspace state and closes the dialog.
 */
export async function confirmStopExtraction(options: {
  id: string
  stopJob: (id: string) => Promise<unknown>
  resolve?: (confirmed: boolean) => void
  reject?: (reason: unknown) => void
  refresh?: () => void
  close: () => void
}): Promise<void> {
  const { id, stopJob, resolve, reject, refresh, close } = options
  try {
    await stopJob(id)
    resolve?.(true)
  } catch (reason) {
    if (reject) reject(reason)
    else resolve?.(false)
  } finally {
    refresh?.()
    close()
  }
}

/**
 * Resolves the active document's latest extraction scoped to the currently selected template
 * so multi-template projects keep trial-review and pilot guidance aligned with the selected template.
 * Priority:
 * 1. Cross-template `pinnedJobId` once it reaches `STOPPED` (so `RailChat` triggers replacement).
 * 2. Any open (non-terminal) extraction on the current PDF source revision (`currentSourceRevisionId`).
 * 3. Template-scoped extraction on the current PDF source revision (so a completed R2 run is never
 *    treated as historical just because an older R1 extraction remains paused!).
 * 4. Any open (non-terminal) extraction on an older source revision (so controls stay reachable when
 *    no current-revision extraction exists yet for the selected template).
 * 5. Newest template-scoped extraction across older source revisions.
 */
export function resolveLatestDocumentJob(options: {
  jobs: readonly DesktopJobSummary[]
  documentId: string
  selectedSchemaId: string | null
  schemas: readonly DesktopSchemaRecord[]
  extractionSchemas?: readonly DesktopExtractionSchemaSummary[]
  pinnedJobId?: string | null
  currentSourceRevisionId?: string | null
}): DesktopJobSummary | undefined {
  const {
    jobs,
    documentId,
    selectedSchemaId,
    schemas,
    extractionSchemas = [],
    pinnedJobId = null,
    currentSourceRevisionId = null,
  } = options
  const docJobs = jobs.filter(j => j.documentId === documentId)
  if (docJobs.length === 0) return undefined
  if (selectedSchemaId === null) {
    if (currentSourceRevisionId) {
      return (
        docJobs.find(j => j.inputs.sourceRevisionId === currentSourceRevisionId && !jobControls(j).terminal)
        ?? docJobs.find(j => j.inputs.sourceRevisionId === currentSourceRevisionId)
        ?? docJobs[0]
      )
    }
    return docJobs[0]
  }
  if (pinnedJobId) {
    const pinned = docJobs.find(j => j.id === pinnedJobId)
    if (pinned && jobControls(pinned).status === 'STOPPED') return pinned
  }
  const openOnCurrentSource = currentSourceRevisionId
    ? docJobs.find(j => j.inputs.sourceRevisionId === currentSourceRevisionId && !jobControls(j).terminal)
    : docJobs.find(j => !jobControls(j).terminal)
  if (openOnCurrentSource) return openOnCurrentSource
  const selectedRevisionIds = new Set([
    ...schemas
      .filter(s => (s.extractionSchemaId ?? s.id) === selectedSchemaId)
      .map(s => s.id),
    ...extractionSchemas
      .filter(s => s.id === selectedSchemaId)
      .map(s => s.latestRevisionId)
      .filter((id): id is string => Boolean(id)),
  ])
  const matchesSelectedTemplate = (j: DesktopJobSummary) =>
    j.extractionSchemaId != null
      ? j.extractionSchemaId === selectedSchemaId
      : selectedRevisionIds.has(j.inputs.schemaRevisionId)
  if (currentSourceRevisionId) {
    const currentSourceTemplateJob = docJobs.find(
      j => j.inputs.sourceRevisionId === currentSourceRevisionId && matchesSelectedTemplate(j),
    )
    if (currentSourceTemplateJob) return currentSourceTemplateJob
  }
  const openOlderSource = docJobs.find(j => !jobControls(j).terminal)
  if (openOlderSource) return openOlderSource
  return docJobs.find(matchesSelectedTemplate)
}

export function isReviewLockedForAdmission(options: {
  activeSourceRevisionId: string | undefined
  activeDocumentId: string | undefined
  admittingSources: Readonly<Record<string, number>>
  pendingAdmittedJob: { documentId: string; jobId: string } | null
  jobs: readonly Pick<JobSummary, 'id'>[]
}): boolean {
  const { activeSourceRevisionId, activeDocumentId, admittingSources, pendingAdmittedJob, jobs } = options
  if (activeSourceRevisionId && (admittingSources[activeSourceRevisionId] ?? 0) > 0) return true
  if (
    activeDocumentId
    && pendingAdmittedJob
    && pendingAdmittedJob.documentId === activeDocumentId
    && !jobs.some(j => j.id === pendingAdmittedJob.jobId)
  ) {
    return true
  }
  return false
}

export async function guardAdmitForActiveDocument(options: {
  activeSourceRevisionId: string | undefined
  sourceRevisionIds: readonly string[]
  ensureBeforeExit?: (() => Promise<void>) | null
}): Promise<void> {
  const { activeSourceRevisionId, sourceRevisionIds, ensureBeforeExit } = options
  if (activeSourceRevisionId && sourceRevisionIds.includes(activeSourceRevisionId)) {
    await ensureBeforeExit?.()
  }
}

/**
 * Re-verifies pending/failed manual Review saves right before switching the open document onto a newly
 * admitted job. If a save raced and failed during admission, keeps the prior keyed Review mounted (pinning
 * `previousShownJobId` when selection was implicit `latest`) so its error and editor state stay visible.
 */
export async function commitAdmittedJobSelection(options: {
  activeSourceRevisionId: string | undefined
  documentId: string | undefined
  sourceRevisionIds: readonly string[]
  matchedJobId: string | undefined
  previousShownJobId: string | undefined
  explicitJobId: string
  origin: NavLocationSnapshot
  readLocation: () => NavLocationSnapshot
  ensureBeforeExit?: (() => Promise<void>) | null
  onSelectAdmitted: (documentId: string, jobId: string) => void
  onPinPreviousJob: (documentId: string, previousJobId: string) => void
}): Promise<string | undefined> {
  const {
    activeSourceRevisionId,
    documentId,
    sourceRevisionIds,
    matchedJobId,
    previousShownJobId,
    explicitJobId,
    origin,
    readLocation,
    ensureBeforeExit,
    onSelectAdmitted,
    onPinPreviousJob,
  } = options
  if (!documentId || !matchedJobId || !shouldSelectAdmittedExtraction(origin, readLocation(), matchedJobId)) {
    return undefined
  }
  try {
    await guardAdmitForActiveDocument({
      activeSourceRevisionId,
      sourceRevisionIds,
      ensureBeforeExit,
    })
  } catch {
    if (!explicitJobId && previousShownJobId && previousShownJobId !== matchedJobId) {
      onPinPreviousJob(documentId, previousShownJobId)
    }
    return undefined
  }
  if (!shouldSelectAdmittedExtraction(origin, readLocation(), matchedJobId)) {
    return undefined
  }
  onSelectAdmitted(documentId, matchedJobId)
  return matchedJobId
}

function Board({
  projectId,
  route,
  preferredPanel,
  documentId,
  activeDocumentId,
  jobId,
  select,
  commitSelect,
  onNavigate,
  onDeleteSourceDocument,
  onDownloadSourceDocument,
  onResumeBatch,
  guardNavigation,
  ensureBeforeExit,
  getNavLocation,
  onHome,
  onOpenWizard,
  registerBeforeExit,
  onReprocessDefaultsChange,
  column,
}: {
  column: HTMLElement | null
  projectId: string
  route: NavigableRoute
  preferredPanel?: InspectorView
  activeDocumentId: string | null
  /** Stable `document.id` of the open PDF, or empty on the Project overview. */
  documentId: string
  jobId: string
  select: (documentId?: string, jobId?: string, cut?: SavedReviewCut) => void
  commitSelect?: (documentId?: string, jobId?: string, cut?: SavedReviewCut) => void
  onNavigate: (next: NavigableRoute, replace?: boolean, panel?: InspectorView) => void
  onDeleteSourceDocument: (sourceDocumentId: string) => Promise<void>
  onDownloadSourceDocument: (sourceDocumentId: string, name: string) => Promise<void>
  onResumeBatch: (batch: BatchExtraction) => Promise<void>
  guardNavigation?: (navigate: () => void) => void
  ensureBeforeExit?: () => Promise<void>
  getNavLocation?: () => NavLocationSnapshot
  onHome: () => void
  onOpenWizard?: () => void
  registerBeforeExit?: (flush: (() => Promise<void>) | null) => void
  onReprocessDefaultsChange?: (defaults: { ocr: boolean; ocrModel: OcrModel }) => void
}) {
  const { data, work, refresh } = useSession()
  const { jobs, schemas, sources, preparation } = data
  const [panel, setPanel] = useState<InspectorView>(
    () => (route.kind === 'document' && route.compare ? 'compare' : (preferredPanel ?? 'chat')),
  )
  const routeCompareKey = route.kind === 'document' && route.compare ? JSON.stringify(route.compare) : null
  useEffect(() => {
    if (routeCompareKey) {
      setPanel('compare')
    } else if (preferredPanel) {
      setPanel(preferredPanel)
    }
  }, [routeCompareKey, preferredPanel, documentId])
  const view: InspectorView = resolveInspectorView(panel, jobId)
  const currentViewRef = useRef<InspectorView>(view)
  currentViewRef.current = view
  const boardNavGenRef = useRef(0)
  const readBoardLocation = useCallback((): NavLocationSnapshot => {
    const base = getNavLocation?.() ?? { projectId, documentId, navGen: 0 }
    return {
      ...base,
      navGen: base.navGen + boardNavGenRef.current,
      view: base.documentId ? currentViewRef.current : undefined,
    }
  }, [getNavLocation, projectId, documentId])
  const [railOpen, setRailOpen] = useState(true)
  const [selection] = useState(createSelectionChannel)
  const defaultTemplateHints = useMemo(
    () => defaultTemplateHintsForProject(data, projectId),
    [data, projectId],
  )
  const [selectedSchemaId, setSelectedSchemaId] = useState<string | null>(
    () => pinSelectedTemplateId(null, data.extractionSchemas, null, null, defaultTemplateHints),
  )
  const [pendingCreatedSchemaId, setPendingCreatedSchemaId] = useState<string | null>(null)
  const [deletedSchemaIds, setDeletedSchemaIds] = useState<ReadonlySet<string>>(() => new Set())
  const selectSchema = useCallback((nextId: string | null) => {
    setSelectedSchemaId(nextId)
    if (nextId !== null) {
      setDeletedSchemaIds(current => {
        if (!current.has(nextId)) return current
        const next = new Set(current)
        next.delete(nextId)
        return next
      })
    }
    if (nextId !== null && !(data.extractionSchemas ?? []).some(item => item.id === nextId)) {
      setPendingCreatedSchemaId(nextId)
    } else {
      setPendingCreatedSchemaId(null)
    }
  }, [data.extractionSchemas])
  const routeExtractionForSync = route.kind === 'document'
    ? (route.extractionId ?? (route.compare?.mode === 'runs' ? (route.compare.targetExtractionId ?? route.compare.baselineExtractionId) : null))
    : null
  const lastSyncedExtractionRef = useRef<string | null>(null)
  useEffect(() => {
    if (!routeExtractionForSync) {
      lastSyncedExtractionRef.current = null
      return
    }
    if (lastSyncedExtractionRef.current === routeExtractionForSync) return
    const ownerSchemaId = resolveSchemaIdForExtraction(routeExtractionForSync, jobs, schemas)
    if (!ownerSchemaId) return
    lastSyncedExtractionRef.current = routeExtractionForSync
    selectSchema(ownerSchemaId)
  }, [routeExtractionForSync, jobs, schemas, selectSchema])
  const handleSchemaDeleted = useCallback((deletedId: string) => {
    setDeletedSchemaIds(current => {
      const next = new Set(current)
      next.add(deletedId)
      return next
    })
    setPendingCreatedSchemaId(current => (current === deletedId ? null : current))
    setSelectedSchemaId(current => {
      const nextDeleted = new Set(deletedSchemaIds)
      nextDeleted.add(deletedId)
      return pinSelectedTemplateId(
        current === deletedId ? null : current,
        data.extractionSchemas,
        null,
        nextDeleted,
        defaultTemplateHints,
      )
    })
  }, [data.extractionSchemas, deletedSchemaIds, defaultTemplateHints])
  useEffect(() => {
    if (deletedSchemaIds.size === 0) return
    const liveIds = new Set((data.extractionSchemas ?? []).map(item => item.id))
    const stillStale = [...deletedSchemaIds].filter(id => liveIds.has(id))
    if (stillStale.length !== deletedSchemaIds.size) {
      setDeletedSchemaIds(new Set(stillStale))
    }
  }, [data.extractionSchemas, deletedSchemaIds])
  useEffect(() => {
    if (pendingCreatedSchemaId && (data.extractionSchemas ?? []).some(item => item.id === pendingCreatedSchemaId)) {
      setPendingCreatedSchemaId(null)
      return
    }
    const pinned = pinSelectedTemplateId(
      selectedSchemaId,
      data.extractionSchemas,
      pendingCreatedSchemaId,
      deletedSchemaIds,
      defaultTemplateHints,
    )
    if (pinned !== selectedSchemaId) setSelectedSchemaId(pinned)
  }, [selectedSchemaId, pendingCreatedSchemaId, data.extractionSchemas, deletedSchemaIds, defaultTemplateHints])
  const [pendingAdmittedJob, setPendingAdmittedJobState] = useState<{ documentId: string; jobId: string } | null>(null)
  const pendingAdmittedJobRef = useRef<{ documentId: string; jobId: string } | null>(null)
  const setPendingAdmittedJob = useCallback((next: { documentId: string; jobId: string } | null) => {
    pendingAdmittedJobRef.current = next
    setPendingAdmittedJobState(next)
  }, [])
  const [admittingSources, setAdmittingSources] = useState<Record<string, number>>({})
  const markAdmittingSources = (ids: readonly string[], delta: 1 | -1) => {
    setAdmittingSources(current => {
      const next = { ...current }
      for (const id of ids) {
        const count = (next[id] ?? 0) + delta
        if (count > 0) next[id] = count
        else delete next[id]
      }
      return next
    })
  }
  const [ocr, setOcr] = useState(false)
  const [ocrModel, setOcrModel] = useState<OcrModel>(data.preferences.ocrModel)
  const [layout, setLayout] = useState<SourceLayoutOption>('single')
  const [reprocessLayout, setReprocessLayout] = useState<SourceLayoutOption>('single')
  const prevPrefOcr = useRef<OcrModel>(data.preferences.ocrModel)
  useEffect(() => {
    const synced = syncOcrPreference(ocrModel, prevPrefOcr.current, data.preferences.ocrModel)
    prevPrefOcr.current = synced.prefOcr
    if (synced.ocrModel !== ocrModel) setOcrModel(synced.ocrModel)
  }, [data.preferences.ocrModel, ocrModel])
  useEffect(() => {
    onReprocessDefaultsChange?.({ ocr, ocrModel })
  }, [ocr, ocrModel, onReprocessDefaultsChange])

  // Async background PDF ingestion queue tracking (listSourceIngestions + Retry/Dismiss).
  const [ingestions, setIngestions] = useState<SourceIngestion[]>([])
  const [ingestionPollTick, setIngestionPollTick] = useState(0)
  const trackedWorkflowIdsRef = useRef<Set<string>>(new Set())
  const reconciledIngestionIdsRef = useRef<Set<string>>(new Set())
  const hadLiveIngestionsRef = useRef(false)
  useEffect(() => {
    trackedWorkflowIdsRef.current = new Set()
    reconciledIngestionIdsRef.current = new Set()
    hadLiveIngestionsRef.current = false
    setIngestions([])
  }, [projectId])
  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let consecutiveErrors = 0
    const poll = async () => {
      let shouldContinue = false
      let delayMs = 1500
      try {
        const workflowIds = [...trackedWorkflowIdsRef.current]
        const listing = await listSourceIngestionsChunked({ projectId, workflowIds })
        if (!alive) return
        consecutiveErrors = 0
        setIngestions(listing.ingestions)
        let refreshSources = false
        const stillLive = new Set<string>()
        for (const row of listing.ingestions) {
          if (row.status === 'queued' || row.status === 'parsing') {
            stillLive.add(row.workflowId)
          } else if (row.status === 'succeeded' && !reconciledIngestionIdsRef.current.has(row.workflowId)) {
            reconciledIngestionIdsRef.current.add(row.workflowId)
            refreshSources = true
          } else if (row.status === 'failed' && trackedWorkflowIdsRef.current.has(row.workflowId)) {
            // The old revision stays current. Unlock its menu once the reread settles.
            refreshSources = true
          }
        }
        trackedWorkflowIdsRef.current = stillLive
        hadLiveIngestionsRef.current = stillLive.size > 0
        if (refreshSources) refresh?.()
        shouldContinue = stillLive.size > 0
      } catch {
        // Keep polling with capped backoff on transient errors while ingestions remain in flight.
        consecutiveErrors += 1
        delayMs = Math.min(1500 * (2 ** Math.min(consecutiveErrors - 1, 3)), 10_000)
        shouldContinue = trackedWorkflowIdsRef.current.size > 0 || hadLiveIngestionsRef.current
      } finally {
        if (alive && shouldContinue) {
          timer = setTimeout(() => { void poll() }, delayMs)
        }
      }
    }
    void poll()
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [projectId, ingestionPollTick, refresh])
  const [dialog, open] = useState<BoardDialog>()
  const [stoppingDialogId, setStoppingDialogId] = useState<string | null>(null)
  const stoppingDialogRef = useRef<string | null>(null)
  stoppingDialogRef.current = stoppingDialogId
  const [pinnedRestartJob, setPinnedRestartJob] = useState<{ documentId: string; jobId: string } | null>(null)
  useEffect(() => {
    setPinnedRestartJob(null)
  }, [documentId, selectedSchemaId])
  const stopDialogResolveRef = useRef<((confirmed: boolean) => void) | null>(null)
  stopDialogResolveRef.current = dialog?.kind === 'stop' ? (dialog.resolve ?? null) : null
  useEffect(() => () => { stopDialogResolveRef.current?.(false) }, [])
  const [baseParsedSource, setBaseParsedSource] = useState<{ id: string; source: PinnedExtractionSource | null } | null>(null)
  const [pinnedParsedSource, setPinnedParsedSource] = useState<{ extractionId: string; source: PinnedExtractionSource } | null>(null)
  const [compareSource, setCompareSource] = useState<CompareSourceState | null>(null)
  const [evidenceRequest, setEvidenceRequest] = useState<EvidenceJumpRequest | null>(null)
  const evidenceJumpSeqRef = useRef(0)
  const compareSourceAbortRef = useRef<AbortController | null>(null)
  useEffect(() => () => { compareSourceAbortRef.current?.abort() }, [])
  const close = () => {
    if (stoppingDialogRef.current !== null) return
    open(current => {
      if (current?.kind === 'stop') current.resolve?.(false)
      return undefined
    })
  }

  const source = sources.find(s => s.documentId === documentId)
  const latest = source
    ? resolveLatestDocumentJob({
        jobs,
        documentId: source.documentId,
        selectedSchemaId,
        schemas,
        extractionSchemas: data.extractionSchemas,
        pinnedJobId: pinnedRestartJob?.documentId === source.documentId ? pinnedRestartJob.jobId : null,
        currentSourceRevisionId: source.id,
      })
    : undefined
  const job = jobId ? jobs.find(j => j.id === jobId) : latest
  useEffect(() => {
    const pending = pendingAdmittedJobRef.current
    if (!pending) return
    if (pending.documentId !== documentId || jobs.some(j => j.id === pending.jobId)) {
      setPendingAdmittedJob(null)
    }
  }, [documentId, jobs, setPendingAdmittedJob])
  const shownId = job?.id

  const sourceIdForParsed = source?.id ?? null
  useEffect(() => {
    if (!sourceIdForParsed) return
    const controller = new AbortController()
    void readDesktopParsedDocument(sourceIdForParsed, controller.signal).then(
      loaded => { if (!controller.signal.aborted) setBaseParsedSource({ id: sourceIdForParsed, source: loaded }) },
      () => { if (!controller.signal.aborted) setBaseParsedSource({ id: sourceIdForParsed, source: null }) },
    )
    return () => controller.abort()
  }, [sourceIdForParsed])

  const handlePinnedDocument = useCallback((extractionId: string, nextSource: PinnedExtractionSource | null) => {
    setPinnedParsedSource(current => {
      if (nextSource) return { extractionId, source: nextSource }
      return current?.extractionId === extractionId ? null : current
    })
  }, [])

  // Unconditionally drop historical Compare source & abort in-flight requests whenever the
  // active document changes (even while Compare remains active) or when leaving Compare view.
  useEffect(() => {
    compareSourceAbortRef.current?.abort()
    compareSourceAbortRef.current = null
    setCompareSource(null)
  }, [documentId])
  useEffect(() => {
    if (view !== 'compare') {
      compareSourceAbortRef.current?.abort()
      compareSourceAbortRef.current = null
      setCompareSource(null)
    }
  }, [view])

  const activePinnedSource = pinnedParsedSource && pinnedParsedSource.extractionId === shownId
    ? pinnedParsedSource.source
    : null
  const activeBaseSource = baseParsedSource && baseParsedSource.id === source?.id
    ? baseParsedSource.source
    : null
  const activeCompareSource = compareSource && (!compareSource.documentId || compareSource.documentId === source?.documentId)
    ? compareSource
    : null
  const pdfId = resolveDisplayedSourceRevisionId(view, source, job)
  const activeBaseDocument = activeBaseSource?.document ?? null
  const viewerSource = resolveViewerSource({
    view,
    currentSourceId: source?.id,
    displayedPdfId: pdfId,
    shownJobId: shownId,
    baseSource: baseParsedSource,
    pinnedSource: pinnedParsedSource,
    compareSource: activeCompareSource,
  })

  const compareSourceRef = useRef(activeCompareSource)
  useLayoutEffect(() => { compareSourceRef.current = activeCompareSource }, [activeCompareSource])
  const jobsRef = useRef(jobs)
  useLayoutEffect(() => { jobsRef.current = jobs }, [jobs])
  const currentDocumentIdRef = useRef(source?.documentId)
  useLayoutEffect(() => { currentDocumentIdRef.current = source?.documentId }, [source?.documentId])
  const currentSourceIdRef = useRef(source?.id)
  useLayoutEffect(() => { currentSourceIdRef.current = source?.id }, [source?.id])
  const activeBaseDocumentRef = useRef(activeBaseDocument)
  useLayoutEffect(() => { activeBaseDocumentRef.current = activeBaseDocument }, [activeBaseDocument])
  const viewerPdfIdRef = useRef(viewerSource.pdfId)
  useLayoutEffect(() => { viewerPdfIdRef.current = viewerSource.pdfId }, [viewerSource.pdfId])

  const handleSelectEvidence = useCallback((anchor: ParsedEvidenceAnchor, link?: EvidenceLink) => {
    setEvidenceRequest({
      seq: ++evidenceJumpSeqRef.current,
      anchor,
      link,
      compare: false,
      sourceRevisionId: viewerPdfIdRef.current ?? null,
    })
  }, [])

  const handleCompareEvidence = useCallback((
    anchorId: string,
    occurrenceIds?: readonly string[],
    link?: ReviewEvidenceLink,
    context?: CompareEvidenceContext,
  ) => {
    dispatchCompareEvidence(
      {
        getCurrentDocumentId: () => currentDocumentIdRef.current,
        getCurrentDocument: () => activeBaseDocumentRef.current,
        getCurrentSourceId: () => currentSourceIdRef.current,
        getJobSourceRevisionId: targetId => jobsRef.current.find(j => j.id === targetId)?.inputs.sourceRevisionId ?? null,
        getCachedCompareSource: () => compareSourceRef.current,
        setCompareSource,
        onJump: (anchor, targetLink, resolvedSourceRevisionId) => {
          setEvidenceRequest({
            seq: ++evidenceJumpSeqRef.current,
            anchor,
            link: targetLink,
            compare: true,
            sourceRevisionId: resolvedSourceRevisionId ?? null,
          })
        },
        readPinnedSource: (targetId, signal) => readDesktopParsedDocument(targetId, signal),
        abortRef: compareSourceAbortRef,
      },
      anchorId,
      occurrenceIds,
      link,
      context,
    )
  }, [])

  function show(next: InspectorView, targetJobId?: string) {
    const pendingAdmittedJobId = source && pendingAdmittedJobRef.current?.documentId === source.documentId
      ? pendingAdmittedJobRef.current.jobId
      : undefined
    const resolved = resolveViewSelection(next, {
      latestJobId: latest?.id,
      pendingAdmittedJobId,
      targetJobId,
    })
    const apply = () => {
      if (next !== currentViewRef.current) {
        boardNavGenRef.current += 1
        currentViewRef.current = next
      }
      setPanel(resolved.panel)
      const retainedCut = route.kind === 'document' && route.extractionId === resolved.jobId ? route.reviewCut : undefined
      if (source) (commitSelect ?? select)(source.documentId, resolved.jobId, retainedCut)
    }
    if (source && guardNavigation && shouldGuardJobViewSwitch(shownId, resolved.jobId, latest?.id)) {
      guardNavigation(apply)
      return
    }
    apply()
  }

  function selectJob(j: JobSummary, cut?: SavedReviewCut, onSelected?: () => void) {
    selectHistoricalJob({
      currentCut: route.kind === 'document' ? route.reviewCut : undefined,
      nextCut: cut,
      job: j,
      currentDocumentId: documentId,
      currentSelectedSchemaId: selectedSchemaId,
      currentJobId: shownId,
      sources,
      schemas,
      guardNavigation: guardNavigation ?? (fn => fn()),
      commitSelect: (nextDocId, nextJobId, nextCut) => {
        setPanel('chat')
        ;(commitSelect ?? select)(nextDocId, nextJobId, nextCut)
        onSelected?.()
      },
      onSelectSchema: selectSchema,
    })
  }

  function importFiles(files?: Ticket[]) {
    work('Queueing PDFs…', async () => {
      const picked = files ?? await pickPdfs()
      if (!picked.length) return
      await call('weights', { ocr, ocrModel })
      try {
        await queueTicketsInChunks({
          projectId,
          ocr,
          ocrModel,
          layout,
          files: picked,
          onChunkQueued: queued => {
            for (const workflowId of queued.workflowIds) {
              trackedWorkflowIdsRef.current.add(workflowId)
            }
            hadLiveIngestionsRef.current = true
            setIngestions(current => {
              const incoming = new Set(queued.ingestions.map(item => item.workflowId))
              return [...queued.ingestions, ...current.filter(item => !incoming.has(item.workflowId))]
            })
          },
        })
      } finally {
        setIngestionPollTick(tick => tick + 1)
      }
      return picked.length === 1 ? 'PDF queued for import.' : `${picked.length} PDFs queued for import.`
    })
  }

  async function handleRetryIngestion(workflowId: string) {
    const admitted = await call<{ kind: 'admitted'; workflowId: string } | { kind: 'replayed'; document: unknown }>(
      'retrySourceIngestion',
      { projectId, id: workflowId },
    )
    if (admitted.kind === 'admitted') {
      trackedWorkflowIdsRef.current.add(admitted.workflowId)
    }
    refresh?.()
    setIngestionPollTick(tick => tick + 1)
  }

  async function handleDismissIngestion(workflowId: string) {
    await call('dismissSourceIngestion', { projectId, id: workflowId })
    trackedWorkflowIdsRef.current.delete(workflowId)
    setIngestions(current => current.filter(item => item.workflowId !== workflowId))
    setIngestionPollTick(tick => tick + 1)
  }

  const receive = useEffectEvent((files: Ticket[]) => importFiles(files))
  useEffect(() => bindDrop(onDrop, receive, () => !!document.querySelector('dialog[open]')), [])

  // Direct extraction admission with zero per-send modal friction (P1 Web parity).
  async function admitExtraction(
    mode: 'single' | 'sample' | 'batch',
    schemaRevisionId: string,
    sourceRevisionIds: readonly string[],
    originOverride?: NavLocationSnapshot,
    extractToken?: string,
    expectedTargetOverride?: Target,
    expectedReasoningTargetOverride?: Target | null,
  ): Promise<string | undefined> {
    const { target, reasoningTarget } = resolveAdmitTargets(
      data,
      expectedTargetOverride,
      expectedReasoningTargetOverride,
    )
    setPinnedRestartJob(null)
    const previousShownJobId = job?.id ?? latest?.id
    markAdmittingSources(sourceRevisionIds, 1)
    try {
      await guardAdmitForActiveDocument({
        activeSourceRevisionId: source?.id,
        sourceRevisionIds,
        ensureBeforeExit,
      })
      const origin = originOverride ?? readBoardLocation()
      const request = crypto.randomUUID()
      const ids = await call<string[]>('admit', {
        request,
        mode,
        projectId,
        schemaId: schemaRevisionId,
        sourceIds: [...sourceRevisionIds],
        target,
        ...(reasoningTarget ? { reasoningTarget } : {}),
        ...(extractToken ? { extractToken } : {}),
      })
      const matched = source ? batchJobForSource(sourceRevisionIds, ids, source.id) : undefined
      const selectedJobId = await commitAdmittedJobSelection({
        activeSourceRevisionId: source?.id,
        documentId: source?.documentId,
        sourceRevisionIds,
        matchedJobId: matched,
        previousShownJobId,
        explicitJobId: jobId,
        origin,
        readLocation: readBoardLocation,
        ensureBeforeExit,
        onSelectAdmitted: (docId, admittedId) => {
          setPendingAdmittedJob({ documentId: docId, jobId: admittedId })
          ;(commitSelect ?? select)(docId, admittedId)
        },
        onPinPreviousJob: (docId, prevId) => {
          ;(commitSelect ?? select)(docId, prevId)
        },
      })
      refresh?.()
      return selectedJobId
    } finally {
      markAdmittingSources(sourceRevisionIds, -1)
    }
  }

  async function controlExtraction(targetJob: JobSummary, action: 'pause' | 'resume' | 'retry' | 'stop'): Promise<boolean | void> {
    if (action === 'pause') {
      await call('control', { id: targetJob.id, intent: 'PAUSE' })
      refresh?.()
      return true
    }
    if (action === 'stop') {
      return new Promise<boolean>((resolve, reject) => {
        let settled = false
        const settle = (confirmed: boolean) => {
          if (settled) return
          settled = true
          resolve(confirmed)
        }
        const fail = (reason: unknown) => {
          if (settled) return
          settled = true
          reject(reason)
        }
        open(current => {
          if (current?.kind === 'stop') current.resolve?.(false)
          return { kind: 'stop', id: targetJob.id, resolve: settle, reject: fail }
        })
      })
    }
    // Resume / Retry: run directly when unknown === 0 and targets unchanged; gate when unknown > 0 or target(s) changed/missing
    // (including backend-enforced `'connection_changed'` when renderer cache is stale).
    const { fields: currentTarget, reasoning: currentReasoningTarget } = extractDestinations(data)
    return resumeExtractionFlow({
      job: targetJob,
      currentTarget,
      currentReasoningTarget,
      callResume: params => call('resume', params),
      openConsent: () => {
        open(buildResumeConsentSend(targetJob, schemas, data.extractionSchemas))
      },
      refresh,
    })
  }

  function reprocess(
    request: Extract<BoardDialog, { kind: 'reprocess' }>,
  ) {
    work('Queueing PDF…', async () => {
      // The background converter verifies the local weights before using them. Missing models
      // leave a retryable failure without holding the dialog open for a second Python process.
      const admitted = await call<SourceIngestion>('queueSourceReprocess', {
        projectId, sourceDocumentId: request.documentId,
        expectedRepresentationId: request.id, requestKey: request.requestKey,
        ocr, ocrModel, layout: reprocessLayout,
      })
      trackedWorkflowIdsRef.current.add(admitted.workflowId)
      hadLiveIngestionsRef.current = true
      setIngestions(current => [admitted, ...current.filter(row => row.workflowId !== admitted.workflowId)])
      setIngestionPollTick(tick => tick + 1)
      close()
      return 'Reprocessing in the background. You can keep working.'
    })
  }

  const ocrOptions = ocrEngineOptions(data.modelInventory)
  const localOcr = (
    <div className="flex flex-wrap items-center gap-2">
      <label className="flex cursor-pointer items-center gap-1.5">
        <input type="checkbox" className="accent-accent" checked={ocr} onChange={e => setOcr(e.target.checked)} />Local OCR
      </label>
      {ocr && (
        <select
          aria-label="OCR model"
          className="h-8 rounded-control border border-line-strong bg-surface px-2 text-compact text-ink"
          value={ocrModel}
          onChange={event => setOcrModel(event.target.value as OcrModel)}
        >
          {ocrOptions.map(opt => (
            <option key={opt.id} value={opt.id}>{opt.label}</option>
          ))}
        </select>
      )}
    </div>
  )

  const layoutPicker = (
    currentLayout: SourceLayoutOption,
    onChangeLayout: (next: SourceLayoutOption) => void,
    ariaLabel = 'Page layout',
  ) => (
    <label className="flex items-center gap-1.5 text-compact text-ink-muted">
      <span>Page layout</span>
      <select
        aria-label={ariaLabel}
        className="h-8 rounded-control border border-line-strong bg-surface px-2 text-compact text-ink"
        value={currentLayout}
        onChange={event => onChangeLayout(event.target.value as SourceLayoutOption)}
      >
        <option value="single">Single page</option>
        <option value="spread">Two-page spread</option>
      </select>
    </label>
  )

  const canResumeBatch = useCallback(
    (batch: BatchExtraction) =>
      batch.members.some(member => {
        const matched = jobs.find(j => j.id === member.extractionId)
        return Boolean(matched && jobControls(matched).canResume)
      }),
    [jobs],
  )

  const projectName = data.projects.find(p => p.id === projectId)!.name

  return <>
    {!source ? <Project
      data={data}
      projectId={projectId}
      activeDocumentId={activeDocumentId}
      selectedSchemaId={selectedSchemaId}
      onSelectSchema={selectSchema}
      onSchemaDeleted={handleSchemaDeleted}
      resource={routeProjectResource(route)}
      onNavigate={(next, replace) => {
        if (next.kind === 'document') {
          const targetExtractionId = next.extractionId ?? (next.compare?.mode === 'runs' ? (next.compare.targetExtractionId ?? next.compare.baselineExtractionId) : undefined)
          const ownerSchemaId = resolveSchemaIdForExtraction(targetExtractionId, jobs, schemas)
          if (ownerSchemaId) {
            lastSyncedExtractionRef.current = targetExtractionId ?? null
            selectSchema(ownerSchemaId)
          }
          const nextPanel: InspectorView = next.compare ? 'compare' : next.extractionId ? 'results' : 'chat'
          setPanel(nextPanel)
          setRailOpen(true)
          onNavigate(next, replace, nextPanel)
          return
        }
        onNavigate(next, replace)
      }}
      onResumeBatch={onResumeBatch}
      canResumeBatch={canResumeBatch}
      ingestions={ingestions}
      onRetryIngestion={handleRetryIngestion}
      onDismissIngestion={handleDismissIngestion}
      onDeleteSource={onDeleteSourceDocument}
      onDownloadSource={onDownloadSourceDocument}
      openDocument={docId => { setPanel('chat'); setRailOpen(true); select(docId) }}
      getNavLocation={readBoardLocation}
      onOpenTemplate={(extractionSchemaId, origin) => {
        if (origin && !shouldOpenCreatedTemplate(origin, readBoardLocation(), sources.length > 0)) return
        selectSchema(extractionSchemaId)
        const targetDoc = sources.find(s => s.documentId === activeDocumentId) ?? sources[0]
        if (targetDoc) {
          setPanel('schema')
          setRailOpen(true)
          onNavigate(
            { kind: 'document', projectContextId: projectId, sourceDocumentId: targetDoc.documentId },
            false,
            'schema',
          )
        }
      }}
      onRunBatch={async (schemaRevisionId, sourceRevisionIds) => {
        await admitExtraction('batch', schemaRevisionId, sourceRevisionIds)
      }}
      onHome={onHome}
      onImport={() => importFiles()}
      onReprocess={sourceRevId => {
        const current = sources.find(item => item.id === sourceRevId)
        if (!current || current.reprocessing) return
        setReprocessLayout(layout)
        open({ kind: 'reprocess', id: sourceRevId, documentId: current.documentId, requestKey: crypto.randomUUID() })
      }}
      modelControls={
        <div className="mt-2 flex flex-wrap items-center justify-end gap-3 text-compact text-ink-muted">
          {layoutPicker(layout, setLayout)}
          {localOcr}
          <Button size="sm" onClick={() => open({ kind: 'models' })}>
            PDF models{preparation?.state === 'downloading' && ' · ' + Math.floor(100 * preparation.bytes / preparation.total) + '%'}
          </Button>
        </div>
      }
    /> : <div className="flex h-full min-h-0 min-w-0 bg-canvas">
      {viewerSource.pdfId && (
        <Pdf
          key={source.documentId}
          id={viewerSource.pdfId}
          parsedDocument={viewerSource.parsedDocument}
          markdown={viewerSource.markdown}
          historicalBanner={viewerSource.historicalBanner}
          extractionId={shownId ?? null}
          selection={selection}
          railOpen={railOpen}
          resultsActive={view === 'results'}
          compareActive={view === 'compare'}
          evidenceRequest={evidenceRequest}
          onSelectMark={() => {
            setRailOpen(true)
            if (view !== 'results') show('results', shownId)
          }}
        />
      )}
      {column && createPortal(
        <Inspector
          open={railOpen}
          onToggle={() => setRailOpen(current => !current)}
          projectId={projectId}
          projectName={projectName}
          source={source}
          activeSourceRevisionId={pdfId ?? source.id}
          parsedDocument={activeBaseDocument}
          pinnedParsedDocument={activePinnedSource?.document ?? null}
          view={view}
          onView={show}
          selectedSchemaId={selectedSchemaId}
          onSelectSchema={selectSchema}
          job={job}
          latestJob={latest}
          selection={selection}
          onSelectEvidence={handleSelectEvidence}
          onCompareEvidence={handleCompareEvidence}
          onPinnedDocument={handlePinnedDocument}
          linkedReviewCut={route.kind === 'document' && route.extractionId === shownId ? route.reviewCut : undefined}
          onSelectHistoricalJob={(extractionId, cut, onSelected) => {
            const targetJob = jobs.find(j => j.id === extractionId && j.documentId === source.documentId)
            if (targetJob) selectJob(targetJob, cut, onSelected)
          }}
          onAdmit={admitExtraction}
          onControl={controlExtraction}
          onPinRestartJob={pinnedId =>
            setPinnedRestartJob(pinnedId ? { documentId: source.documentId, jobId: pinnedId } : null)
          }
          onOpenDocument={target => onNavigate(reviewDocumentRoute(projectId, target), false, 'results')}
          roundId={route.kind === 'document' ? route.fromBatchExtractionId : undefined}
          pickDocuments={() => importFiles()}
          uploading={ingestions.some(row => row.status === 'queued' || row.status === 'parsing')}
          onOpenProject={() => onNavigate({ kind: 'project', projectContextId: projectId, tab: 'sources' })}
          initialCompare={route.kind === 'document' ? (route.compare ?? null) : null}
          getNavLocation={readBoardLocation}
          registerBeforeExit={registerBeforeExit}
          admitting={isReviewLockedForAdmission({
            activeSourceRevisionId: source?.id,
            activeDocumentId: source?.documentId,
            admittingSources,
            pendingAdmittedJob,
            jobs,
          })}
        />,
        column,
      )}
    </div>}
    {dialog?.kind === 'models' && (
      <Dialog title="PDF models" close={close}>
        <Models onOpenWizard={onOpenWizard ? () => { close(); onOpenWizard() } : undefined} />
      </Dialog>
    )}
    {dialog?.kind === 'reprocess' && (
      <Dialog title="Reprocess PDF" close={close} confirm={{ label: 'Reprocess', run: () => reprocess(dialog) }}>
        <p>Read the local copy of {sources.find(s => s.id === dialog.id)?.name} again in the background.
          The current revision stays available until the new one is ready. Previous extractions keep their original sources.</p>
        <div className="flex flex-wrap items-center gap-3">
          {layoutPicker(reprocessLayout, setReprocessLayout, 'Reprocess page layout')}
          {localOcr}
        </div>
      </Dialog>
    )}
    {dialog?.kind === 'resume' && (
      <Consent
        key={dialog.id}
        send={dialog}
        close={() => {
          const resumeDialog = dialog
          open(current => (current === resumeDialog ? undefined : current))
        }}
      />
    )}
    {dialog?.kind === 'stop' && (
      <Dialog title="Stop extraction?" close={close} locked={stoppingDialogId === dialog.id} confirm={{
        label: stoppingDialogId === dialog.id ? 'Stopping…' : 'Confirm stop',
        danger: true,
        disabled: stoppingDialogId === dialog.id,
        run: () => {
          const stopDialog = dialog
          stoppingDialogRef.current = stopDialog.id
          setStoppingDialogId(stopDialog.id)
          void confirmStopExtraction({
            id: stopDialog.id,
            stopJob: id => call('control', { id, intent: 'STOP' }),
            resolve: stopDialog.resolve,
            reject: stopDialog.reject,
            refresh,
            close: () => {
              if (stoppingDialogRef.current === stopDialog.id) stoppingDialogRef.current = null
              setStoppingDialogId(current => (current === stopDialog.id ? null : current))
              open(current => (current === stopDialog ? undefined : current))
            },
          })
        },
      }}>
        <p>Stopping is permanent. You cannot resume this extraction. Saved results and corrections will be kept.</p>
      </Dialog>
    )}
  </>
}

export default function App() {
  const [data, setData] = useState<DesktopWorkspaceState>()
  const [history, setHistory] = useState<RouteHistoryState>(() => createRouteHistory())
  const historyRef = useRef(history)
  historyRef.current = history
  const activeEntry = currentRouteEntry(history)
  const route = activeEntry.route
  const projectId = routeProjectId(route)
  const documentId = routeDocumentId(route)
  const jobId = routeExtractionId(route)
  const navGenRef = useRef(0)
  const currentLocationRef = useRef({ projectId, documentId })
  currentLocationRef.current = { projectId, documentId }
  const getNavLocation = useCallback<() => NavLocationSnapshot>(() => ({
    projectId: currentLocationRef.current.projectId,
    documentId: currentLocationRef.current.documentId,
    navGen: navGenRef.current,
  }), [])
  const [dialog, open] = useState<'connections' | 'archive'>()
  const [connectionsApplying, setConnectionsApplying] = useState(false)
  const [providerApplyConsent, setProviderApplyConsent] = useState<{
    changes: readonly ProviderDestinationChange[]
    resolve: (confirmed: boolean) => void
  } | null>(null)
  const providerApplyConsentResolveRef = useRef<((confirmed: boolean) => void) | null>(null)
  providerApplyConsentResolveRef.current = providerApplyConsent?.resolve ?? null
  useEffect(() => () => {
    providerApplyConsentResolveRef.current?.(false)
  }, [])
  const [batchConsent, setBatchConsent] = useState<{
    summary: BatchConsentSummary | SchemaSuggestionConsent
    resolve: (result: BatchConsentResolution) => void
  } | null>(null)
  const batchConsentResolveRef = useRef<((result: BatchConsentResolution) => void) | null>(null)
  batchConsentResolveRef.current = batchConsent?.resolve ?? null
  useEffect(() => () => {
    batchConsentResolveRef.current?.({ confirmed: false, confirmedUnknown: false, switchToCurrentTarget: false })
  }, [])
  const lastBatchResumeDecisionRef = useRef<BatchResumeDecision | null>(null)
  const reprocessDefaultsRef = useRef<{ ocr: boolean; ocrModel?: OcrModel }>({ ocr: false })
  const [wizardOpen, setWizardOpen] = useState(false)
  const [wizardDismissed, setWizardDismissed] = useState(false)
  const [column, setColumn] = useState<HTMLDivElement | null>(null)
  const [archive, setArchive] = useState<Status>()
  const [hardware, setHardware] = useState<HardwareReport | null>(null)
  const [hardwareLoading, setHardwareLoading] = useState(false)
  const hardwareFetched = useRef(false)
  const hardwareMounted = useRef(true)
  const hardwareSeq = useRef(0)
  const [busy, setBusy] = useState(''), [error, setError] = useState(''), [notice, setNotice] = useState('')
  const [revision, update] = useState(0)
  const lock = useRef(false)
  const beforeExitRef = useRef<(() => Promise<void>) | null>(null)
  const appNavSeqRef = useRef(0)
  const cancelShellNavRef = useRef<(() => void) | null>(null)
  const refresh = useCallback(() => update(v => v + 1), [])
  const registerBeforeExit = useCallback((flush: (() => Promise<void>) | null) => {
    beforeExitRef.current = flush
  }, [])
  const cancelPendingAppNavigation = useCallback(() => {
    appNavSeqRef.current += 1
  }, [])
  const registerCancelShellNavigation = useCallback((cancel: (() => void) | null) => {
    cancelShellNavRef.current = cancel
  }, [])
  const ensureBeforeExit = useCallback(async () => {
    await navigateWithFlush(beforeExitRef.current, () => {})
  }, [])
  const guardNavigation = useCallback((navigate: () => void) => {
    cancelShellNavRef.current?.()
    void runGuardedNavigation({
      seqRef: appNavSeqRef,
      flushBeforeLeave: beforeExitRef.current,
      navigate,
    }).catch(reason => {
      setError(explainDesktopError(reason))
    })
  }, [])
  const applyCodexRuntime = useCallback((snapshot: CodexRuntimeSnapshot) => {
    setData(prev => {
      if (!prev) return prev
      const busyNow = snapshot.state === 'downloading' || snapshot.state === 'verifying' || !!snapshot.operation
      return { ...prev, codexRuntime: snapshot, active: prev.active || busyNow }
    })
  }, [])

  useEffect(() => {
    hardwareMounted.current = true
    return () => { hardwareMounted.current = false }
  }, [])
  useEffect(() => {
    const unbindTray = bindTrayQuitFlush(
      onFlushBeforeQuit,
      () => beforeExitRef.current,
      ackQuitFlush,
      reason => setError(explainDesktopError(reason)),
    )
    const flushOnBackground = () => {
      void beforeExitRef.current?.().catch(() => {})
    }
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        flushOnBackground()
      }
    }
    if (typeof window !== 'undefined') window.addEventListener('blur', flushOnBackground)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
    return () => {
      unbindTray()
      if (typeof window !== 'undefined') window.removeEventListener('blur', flushOnBackground)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])
  const loadHardware = useCallback(async (refreshProbe: boolean) => {
    const seq = ++hardwareSeq.current
    setHardwareLoading(true)
    try {
      const raw = await call<unknown>('hardware', refreshProbe ? { refresh: true } : {})
      if (!hardwareMounted.current || hardwareSeq.current !== seq) return
      const parsed = parseHardwareReport(raw)
      if (parsed) {
        setHardware(prev => (!prev || parsed.generation >= prev.generation ? parsed : prev))
      }
    } catch {
      // Hardware probing is advisory only; keep neutral state on failure.
    } finally {
      if (hardwareMounted.current && hardwareSeq.current === seq) setHardwareLoading(false)
    }
  }, [])
  const refreshHardware = useCallback(async () => {
    await loadHardware(true)
  }, [loadHardware])
  useEffect(() => {
    if (!data || hardwareFetched.current) return
    hardwareFetched.current = true
    void loadHardware(false)
  }, [data, loadHardware])
  const work: Work = async (label, operation) => {
    if (lock.current) return false
    lock.current = true
    setBusy(label); setError(''); setNotice('')
    try {
      setNotice(await operation() || '')
      return true
    } catch (reason) {
      setError(explain(reason))
      return false
    } finally {
      lock.current = false; setBusy(''); update(v => v + 1)
    }
  }
  useEffect(() => {
    let alive = true, timer: ReturnType<typeof setTimeout>
    let active = !!data?.active
    // Read once: the polling below repeats `read`, and the archive status changes only through `refresh`.
    let known = !!archive
    async function read() {
      try {
        if (!known) {
          const status = await call<Status>('archive')
          if (!alive) return
          known = true
          setArchive(status)
          if (status.recovery || status.restart) return
        }
        const next = await call<DesktopWorkspaceState>('state', projectId ? { projectId } : {})
        if (!alive) return
        const liveIds = new Set(next.projects.map(p => p.id))
        if (projectId && !liveIds.has(projectId)) {
          navGenRef.current += 1
          setHistory(current => pruneDeletedProject(current, liveIds))
        }
        setData(next)
        active = next.active || !!next.codexRuntime?.inUse
      } catch (reason) { if (alive) setError(explain(reason)) }
      if (alive && (busy || active)) timer = setTimeout(read, 1000)
    }
    void read()
    return () => { alive = false; clearTimeout(timer) }
  }, [projectId, revision, busy])
  const dataRef = useRef(data)
  useLayoutEffect(() => { dataRef.current = data }, [data])
  const askBatchConsent = useCallback(async (summary: BatchConsentSummary | SchemaSuggestionConsent) => {
    const resolution = await new Promise<BatchConsentResolution>(resolve => {
      setBatchConsent(current => {
        current?.resolve({ confirmed: false, confirmedUnknown: false, switchToCurrentTarget: false })
        return { summary, resolve }
      })
    })
    setBatchConsent(current => current?.summary === summary ? null : current)
    return resolution
  }, [])
  const confirmBatchAction = useCallback(async (action: BatchActionConfirmation) => {
    const ws = dataRef.current
    if (!ws) return false
    const summary = buildBatchConsentSummary(action, ws)
    const resolution = await askBatchConsent(summary)
    if (action.kind === 'resume' && summary.batchId && resolution.confirmed) {
      lastBatchResumeDecisionRef.current = {
        batchId: summary.batchId,
        confirmedUnknown: resolution.confirmedUnknown,
        switchToCurrentTarget: resolution.switchToCurrentTarget,
        consentedJobs: summary.resumableJobs,
      }
    }
    if (!resolution.confirmed) return false
    if (action.kind === 'open' || action.kind === 'rerun') {
      const target = resolution.confirmedTarget ?? summary.target
      const reasoningTarget =
        resolution.confirmedReasoningTarget !== undefined
          ? resolution.confirmedReasoningTarget
          : (summary.reasoningTarget ?? null)
      return target ? { confirmed: true, target, reasoningTarget } : false
    }
    return true
  }, [askBatchConsent])
  const confirmDestinationChanges = useCallback(
    async (changes: readonly ProviderDestinationChange[]): Promise<boolean> => {
      const confirmed = await new Promise<boolean>(resolve => {
        setProviderApplyConsent(current => {
          current?.resolve(false)
          return { changes, resolve }
        })
      })
      setProviderApplyConsent(null)
      return confirmed
    },
    [],
  )
  const providerConfigApi = useMemo(
    () => createDesktopProviderConfigApi(call, {
      onMutate: () => update(v => v + 1),
      confirmDestinationChanges,
      renderCodexRuntime: (_connection, initialRuntime, context) => (
        <CodexProviderRuntimePanel
          initialRuntime={initialRuntime}
          onRefreshModels={context?.onRefreshModels}
          onInvalidateModels={context?.onInvalidateModels}
          onAuthStateObserved={context?.onAuthStateObserved}
        />
      ),
    }),
    [confirmDestinationChanges],
  )
  const durableApi = useMemo(
    () => createDesktopDurableApi(call, {
      onMutate: () => update(v => v + 1),
      getWorkspace: () => dataRef.current,
    }),
    [],
  )
  const batchApi = useMemo(
    () => createDesktopBatchApi(call, {
      onMutate: () => update(v => v + 1),
      getWorkspace: () => dataRef.current,
      confirmBatchAction,
      confirmSchemaSuggestion: async summary => (await askBatchConsent(summary)).confirmed,
      getDurableApi: () => durableApi,
      providerConfigApi,
    }),
    [askBatchConsent, confirmBatchAction, durableApi, providerConfigApi],
  )
  const projectApi = useMemo(
    () => createDesktopProjectApi(call, {
      onMutate: () => update(v => v + 1),
      getWorkspace: () => dataRef.current,
      getReprocessDefaults: () => reprocessDefaultsRef.current,
    }),
    [],
  )
  const panel = archive && <Archive status={archive} active={!!data?.active} close={() => open(undefined)}
    beforeInstallUpdate={() => beforeExitRef.current?.() ?? Promise.resolve()}
    refresh={() => { open(undefined); setArchive(undefined); setData(undefined); update(v => v + 1) }} />
  if (archive?.recovery || archive?.restart) return panel
  if (!data) return <main className="grid h-dvh place-content-center gap-2 text-secondary"><p>{error || 'Opening archive…'}</p>{error && <Button onClick={() => update(v => v + 1)}>Retry</Button>}</main>
  const project = data.projects.find(p => p.id === projectId)

  const applyRouteEntry = (next: NavigableRoute, replace = false, panelPref?: InspectorView) => {
    const prevProjectId = routeProjectId(currentRouteEntry(historyRef.current).route)
    appNavSeqRef.current += 1
    navGenRef.current += 1
    currentLocationRef.current = {
      projectId: routeProjectId(next),
      documentId: routeDocumentId(next),
    }
    setHistory(current => pushRoute(current, { route: next, ...(panelPref ? { panel: panelPref } : {}) }, replace))
    if (routeProjectId(next) !== prevProjectId) {
      open(undefined); setError(''); setNotice('')
    }
  }
  const navigateTo = (next: NavigableRoute, replace = false, panelPref?: InspectorView) => {
    const current = currentRouteEntry(historyRef.current).route
    if (isLeavingDocumentRoute(current, next)) {
      guardNavigation(() => applyRouteEntry(next, replace, panelPref))
      return
    }
    applyRouteEntry(next, replace, panelPref)
  }
  const commitSelect = (nextDocumentId = '', nextJobId = '', reviewCut?: SavedReviewCut) => {
    const activeProjectId = currentLocationRef.current.projectId
    if (!activeProjectId) return
    const next: NavigableRoute = nextDocumentId
      ? {
          kind: 'document',
          projectContextId: activeProjectId,
          sourceDocumentId: nextDocumentId,
          ...(nextJobId ? { extractionId: nextJobId, reviewCut } : {}),
        }
      : { kind: 'project', projectContextId: activeProjectId, tab: 'sources' }
    applyRouteEntry(next)
  }
  const select = (nextDocumentId = '', nextJobId = '', reviewCut?: SavedReviewCut) => {
    const activeProjectId = currentLocationRef.current.projectId
    if (!activeProjectId) return
    const next: NavigableRoute = nextDocumentId
      ? {
          kind: 'document',
          projectContextId: activeProjectId,
          sourceDocumentId: nextDocumentId,
          ...(nextJobId ? { extractionId: nextJobId, reviewCut } : {}),
        }
      : { kind: 'project', projectContextId: activeProjectId, tab: 'sources' }
    navigateTo(next)
  }
  const commitChoose = (id: string, nextDocumentId = '') => {
    const next: NavigableRoute = !id
      ? { kind: 'root' }
      : nextDocumentId
        ? { kind: 'document', projectContextId: id, sourceDocumentId: nextDocumentId }
        : { kind: 'project', projectContextId: id, tab: 'sources' }
    applyRouteEntry(next)
  }
  const choose = (id: string, nextDocumentId = '') => {
    const next: NavigableRoute = !id
      ? { kind: 'root' }
      : nextDocumentId
        ? { kind: 'document', projectContextId: id, sourceDocumentId: nextDocumentId }
        : { kind: 'project', projectContextId: id, tab: 'sources' }
    navigateTo(next)
  }
  const stepHistory = (direction: 'back' | 'forward') => {
    const snapshot = historyRef.current
    const preview = direction === 'back' ? goBack(snapshot) : goForward(snapshot)
    if (preview === snapshot) return
    const current = currentRouteEntry(snapshot).route
    const previewTarget = currentRouteEntry(preview).route
    const commit = () => {
      const latest = historyRef.current
      const nextHistory = direction === 'back' ? goBack(latest) : goForward(latest)
      if (nextHistory === latest) return
      const nextTarget = currentRouteEntry(nextHistory).route
      appNavSeqRef.current += 1
      navGenRef.current += 1
      currentLocationRef.current = {
        projectId: routeProjectId(nextTarget),
        documentId: routeDocumentId(nextTarget),
      }
      setHistory(nextHistory)
    }
    if (isLeavingDocumentRoute(current, previewTarget)) {
      guardNavigation(commit)
      return
    }
    commit()
  }
  const confirmShellNavigation = async (next: NavigableRoute): Promise<boolean> => {
    const current = currentRouteEntry(historyRef.current).route
    if (!isLeavingDocumentRoute(current, next)) return true
    try {
      await navigateWithFlush(beforeExitRef.current, () => {})
      return true
    } catch (reason) {
      setError(explainDesktopError(reason))
      return false
    }
  }
  const handleDeleteSourceDocument = async (sourceDocumentId: string) => {
    if (!projectId) return
    await projectApi.deleteSourceDocument(projectId, sourceDocumentId)
    setHistory(current => pruneDeletedDocument(current, projectId, sourceDocumentId))
    refresh()
  }
  const handleDownloadSourceDocument = async (sourceDocumentId: string, name: string) => {
    if (!projectId) return
    await projectApi.downloadSource(projectId, sourceDocumentId, name)
  }
  const handleResumeBatch = async (batch: BatchExtraction) => {
    const ws = dataRef.current
    if (!ws) return
    const decision =
      lastBatchResumeDecisionRef.current?.batchId === batch.batchExtractionId
        ? lastBatchResumeDecisionRef.current
        : null
    lastBatchResumeDecisionRef.current = null
    if (!decision) return
    try {
      const { skippedChanged, failed } = await executeBatchResume({
        workspace: ws,
        decision,
        callResumeBatch: params => call<{ results: BatchResumeResultItem[] }>('resumeBatch', params),
      })
      if (skippedChanged.length > 0) {
        setError(
          `Skipped ${skippedChanged.join(', ')} because its status or connection changed while confirming. Review and resume explicitly.`,
        )
      } else if (failed.length > 0) {
        setError(
          `Could not resume ${failed.map(f => f.sourceName).join(', ')}: ${explain(failed[0]!.code)}`,
        )
      }
    } catch (reason) {
      setError(explainDesktopError(reason))
    } finally {
      refresh()
    }
  }
  const connect = () => { setError(''); setNotice(''); open('connections') }
  const openWizard = () => { setError(''); setNotice(''); setWizardOpen(true) }
  const showWizard = wizardOpen || shouldAutoOpenWizard(data, archive, wizardDismissed)
  const settings = (
    <ProfileMenu label="Local archive" description="Desktop actions" displayName="Local archive">
      <Button onClick={connect}>Configure models</Button>
      <Button disabled={!!busy} onClick={openWizard}>Setup wizard</Button>
      <Button disabled={!!busy} onClick={() => open('archive')}>Backup &amp; updates</Button>
      <Button onClick={() => void quitWithFlush(beforeExitRef.current, () => call('exit')).catch(e => setError(explainDesktopError(e)))}>Quit FREE</Button>
    </ProfileMenu>
  )
  return (
    <ProviderConfigApiProvider api={providerConfigApi}>
      <DurableApiProvider api={durableApi}>
        <BatchApiProvider api={batchApi}>
          <ProjectApiProvider api={projectApi}>
            <Session.Provider value={{ data, busy, error, notice, work, refresh, connect, applyCodexRuntime, hardware, hardwareLoading, refreshHardware }}>
              <Shell
                panels={<div ref={setColumn} data-project-chat className="relative flex min-h-0 shrink-0" />}
                data={data}
                projectId={projectId}
                documentId={documentId}
                route={route}
                onProject={commitChoose}
                onNavigate={applyRouteEntry}
                canBack={canGoBack(history)}
                canForward={canGoForward(history)}
                onBack={() => stepHistory('back')}
                onForward={() => stepHistory('forward')}
                onBeforeNavigate={confirmShellNavigation}
                onSupersedeNavigation={cancelPendingAppNavigation}
                onRegisterCancelNavigation={registerCancelShellNavigation}
                onConfigure={connect}
                session={!data.connections.length ? <div className="min-w-0 flex-1">
                  {!data.projects.length && <button className="mb-3 cursor-pointer text-secondary font-semibold text-accent"
                    onClick={connect} title="Sign in with Codex or configure an API key connection.">Configure Codex</button>}
                  {settings}
                </div> : settings}
              >
                {active => project && data.projectId === projectId ? (
                  <Board
                    key={project.id}
                    activeDocumentId={active}
                    column={column}
                    projectId={project.id}
                    route={route}
                    preferredPanel={activeEntry.panel}
                    documentId={documentId}
                    jobId={jobId}
                    select={select}
                    commitSelect={commitSelect}
                    onNavigate={navigateTo}
                    onDeleteSourceDocument={handleDeleteSourceDocument}
                    onDownloadSourceDocument={handleDownloadSourceDocument}
                    onResumeBatch={handleResumeBatch}
                    guardNavigation={guardNavigation}
                    ensureBeforeExit={ensureBeforeExit}
                    getNavLocation={getNavLocation}
                    onHome={() => choose('')}
                    onOpenWizard={openWizard}
                    registerBeforeExit={registerBeforeExit}
                    onReprocessDefaultsChange={defaults => { reprocessDefaultsRef.current = defaults }}
                  />
                ) : <p role="status" className="p-6 text-secondary text-ink-muted">Opening project…</p>}
              </Shell>
              {!dialog && !batchConsent && !providerApplyConsent && !showWizard && (busy || error || notice) && (
                <div className="fixed bottom-4 left-1/2 z-40 max-w-lg -translate-x-1/2">
                  <Toast
                    message={busy || (error ? <span role="alert" className="text-danger">{error}</span> : notice)}
                    action={busy ? undefined : { label: 'Dismiss', onAction: () => { setError(''); setNotice('') } }}
                  />
                </div>
              )}
              {dialog === 'archive' && panel}
              {dialog === 'connections' && (
                <ModalDialog
                  ariaLabel="Model Configuration"
                  dismissDisabled={connectionsApplying}
                  dismissible={!connectionsApplying}
                  onDismiss={() => {
                    if (!connectionsApplying) open(undefined)
                  }}
                  className="m-auto max-h-[92dvh] w-[min(96vw,58rem)] overflow-y-auto rounded-2xl bg-transparent p-0 text-ink shadow-lift backdrop:bg-ink/55 backdrop:backdrop-blur-[2px]"
                >
                  <Connections
                    onClose={() => {
                      if (!connectionsApplying) open(undefined)
                    }}
                    onBusyChange={setConnectionsApplying}
                  />
                </ModalDialog>
              )}
              {providerApplyConsent && (
                <ProviderApplyConsentDialog
                  changes={providerApplyConsent.changes}
                  onResolve={providerApplyConsent.resolve}
                />
              )}
              {batchConsent?.summary.kind === 'suggest' ? (
                <SchemaSuggestionConsentDialog
                  summary={batchConsent.summary}
                  onResolve={confirmed => batchConsent.resolve({ confirmed, confirmedUnknown: false, switchToCurrentTarget: false })}
                />
              ) : batchConsent && (
                <BatchConsentDialog
                  summary={batchConsent.summary}
                  currentTarget={extractDestinations(data).fields}
                  currentReasoningTarget={extractDestinations(data).reasoning}
                  onResolve={batchConsent.resolve}
                />
              )}
              {showWizard && <SetupWizard onClose={() => { setWizardOpen(false); setWizardDismissed(true) }} />}
            </Session.Provider>
          </ProjectApiProvider>
        </BatchApiProvider>
      </DurableApiProvider>
    </ProviderConfigApiProvider>
  )
}
